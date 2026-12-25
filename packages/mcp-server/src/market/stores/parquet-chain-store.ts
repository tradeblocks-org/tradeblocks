/**
 * ParquetChainStore — option chain snapshots persisted as underlying-first
 * Hive-partitioned Parquet files (option_chain/underlying=X/date=Y/data.parquet).
 *
 * Writes flow through `writeChainPartition` (Phase 1 typed helper); reads use
 * `buildReadChainSQL` against the `market.option_chain` view registered by
 * `createMarketParquetViews`. Coverage via filesystem enumeration (D-26).
 *
 * Note: Phase 3 reorganizes existing `option_chain/date=Y/` directories into
 * `option_chain/underlying=X/date=Y/`. Phase 2 only writes the new layout
 * when the store is called; it does not migrate pre-existing data.
 *
 * D-02 reminder: no method body inspects `ctx.parquetMode`.
 */
import { existsSync } from "fs";
import * as path from "path";
import { ChainStore } from "./chain-store.ts";
import type { ContractRow, CoverageReport } from "./types.ts";
import { buildReadChainSQL } from "./chain-sql.ts";
import { isKnownNonTradingDay, isKnownTradingDay, listPartitionValues } from "./coverage.ts";
import {
  resolveMarketDir,
  withMarketPartitionLock,
  writeChainPartition,
} from "../../db/market-datasets.ts";
import { PartitionRefusalError } from "../../db/parquet-writer.ts";

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

/** One chain file by its own columns, without the ones its folder names would add. */
function chainFileSql(file: string): string {
  return `read_parquet('${escapeSqlLiteral(file)}', hive_partitioning=false)`;
}

/** A chain with fewer distinct contracts than this share of another one is not believed. */
const MIN_CHAIN_FRACTION = 0.5;
const MAX_NAMED_CONTRACTS = 10;

/** A chain write that was refused, wholly or in part, or saved but looks incomplete. */
export class ChainRefusedError extends PartitionRefusalError {
  /** Whether a chain was written; false when the stored state is unchanged. */
  readonly saved: boolean;

  constructor(
    partition: { underlying: string; date: string },
    problems: readonly string[],
    counts: { writtenRows: number; refusedRows: number; saved: boolean },
  ) {
    super(
      `Option chain underlying=${partition.underlying} date=${partition.date}: ${problems.join("; ")}`,
      counts.writtenRows,
      counts.refusedRows,
    );
    this.name = "ChainRefusedError";
    this.saved = counts.saved;
  }
}

export class ParquetChainStore extends ChainStore {
  async writeChain(
    underlying: string,
    date: string,
    rows: ContractRow[],
  ): Promise<{ rowCount: number }> {
    this.refuseNonTradingDay({ underlying, date }, rows.length);
    if (rows.length === 0) {
      if (!isKnownTradingDay(date)) return { rowCount: 0 };
      throw new ChainRefusedError(
        { underlying, date },
        ["no contracts were delivered for a trading day, nothing was written"],
        { writtenRows: 0, refusedRows: 0, saved: false },
      );
    }
    const staging = `_chain_write_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await this.ctx.conn.run(
      `CREATE TEMP TABLE "${staging}" (
         underlying VARCHAR, date VARCHAR, ticker VARCHAR,
         contract_type VARCHAR, strike DOUBLE, expiration VARCHAR,
         dte INTEGER, exercise_style VARCHAR
       )`,
    );
    try {
      const placeholders = rows
        .map((_, i) => {
          const b = i * 8;
          return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`;
        })
        .join(", ");
      const params: unknown[] = rows.flatMap((r) => [
        underlying,
        date,
        r.ticker,
        r.contract_type,
        r.strike,
        r.expiration,
        r.dte ?? null,
        r.exercise_style ?? null,
      ]);
      await this.ctx.conn.run(
        `INSERT INTO "${staging}" VALUES ${placeholders}`,
        params as (string | number | boolean | null | bigint)[],
      );
      return await this.publishStaged(staging, { underlying, date });
    } finally {
      await this.dropTable(staging);
    }
  }

  async writeFromSelect(
    partition: { underlying: string; date: string },
    selectSql: string,
  ): Promise<{ rowCount: number }> {
    this.refuseNonTradingDay(partition, 0);
    const staging = `_chain_import_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    // The SELECT may read the very file it replaces, so it runs under the lock too.
    return this.locked(partition, async () => {
      try {
        await this.ctx.conn.run(`CREATE TEMP TABLE "${staging}" AS ${selectSql}`);
        return await this.publishStaged(staging, partition);
      } finally {
        await this.dropTable(staging);
      }
    });
  }

  private locked<T>(
    partition: { underlying: string; date: string },
    operation: () => Promise<T>,
  ): Promise<T> {
    return withMarketPartitionLock(
      this.ctx.dataDir,
      "option_chain",
      { underlying: partition.underlying, date: partition.date },
      operation,
    );
  }

  private refuseNonTradingDay(
    partition: { underlying: string; date: string },
    refusedRows: number,
  ): void {
    if (!isKnownNonTradingDay(partition.date)) return;
    throw new ChainRefusedError(partition, ["not a trading day, nothing was written"], {
      writtenRows: 0,
      refusedRows,
      saved: false,
    });
  }

  private partitionFile(underlying: string, date: string): string {
    return path.join(
      resolveMarketDir(this.ctx.dataDir),
      "option_chain",
      `underlying=${underlying}`,
      `date=${date}`,
      "data.parquet",
    );
  }

  private async dropTable(name: string): Promise<void> {
    try {
      await this.ctx.conn.run(`DROP TABLE IF EXISTS "${name}"`);
    } catch {
      /* best-effort */
    }
  }

  /** Rows and distinct contracts. Copies of a contract count once, so removing them is no loss. */
  private async chainSize(from: string): Promise<{ rows: number; contracts: number }> {
    const reader = await this.ctx.conn.runAndReadAll(
      `SELECT COUNT(*)::BIGINT, COUNT(DISTINCT ticker)::BIGINT FROM ${from}`,
    );
    const [rows, contracts] = reader.getRows()[0];
    return { rows: Number(rows), contracts: Number(contracts) };
  }

  /** Publish the staged chain under the partition's lock; see `ChainStore.writeChain`. */
  private async publishStaged(
    staging: string,
    partition: { underlying: string; date: string },
  ): Promise<{ rowCount: number }> {
    const { conn, dataDir } = this.ctx;
    const file = this.partitionFile(partition.underlying, partition.date);
    const conflicts = `${staging}_conflicts`;
    const accepted = `${staging}_accepted`;
    return this.locked(partition, async () => {
      try {
        const problems: string[] = [];
        const staged = await this.chainSize(`(SELECT DISTINCT * FROM "${staging}")`);
        const refuseAll = (problem: string) =>
          new ChainRefusedError(partition, [...problems, problem], {
            writtenRows: 0,
            refusedRows: staged.rows,
            saved: false,
          });
        const stored = existsSync(file) ? chainFileSql(file) : null;
        let current: { rows: number; contracts: number } | null = null;
        if (stored !== null) {
          try {
            current = await this.chainSize(stored);
          } catch (error) {
            const why = error instanceof Error ? error.message : String(error);
            throw refuseAll(
              `the stored chain could not be read, so nothing was written (${why}); ` +
                `move ${file} aside and fetch the day again`,
            );
          }
        }
        await conn.run(
          `CREATE TEMP TABLE "${conflicts}" AS
           SELECT ticker FROM (SELECT DISTINCT * FROM "${staging}")
            GROUP BY ticker HAVING COUNT(*) > 1`,
        );
        const conflicting = (
          await conn.runAndReadAll(`SELECT ticker FROM "${conflicts}" ORDER BY ticker`)
        )
          .getRows()
          .map((row) => String(row[0]));
        // IS NOT DISTINCT FROM: a contract without a ticker is compared like any other.
        const isConflict = (row: string) =>
          `EXISTS (SELECT 1 FROM "${conflicts}" AS c WHERE c.ticker IS NOT DISTINCT FROM ${row}.ticker)`;
        const keepStored =
          stored !== null && conflicting.length > 0
            ? `UNION ALL BY NAME
               SELECT DISTINCT * FROM ${stored} AS s WHERE ${isConflict("s")}`
            : "";
        await conn.run(
          `CREATE TEMP TABLE "${accepted}" AS
           SELECT DISTINCT * FROM "${staging}" AS n WHERE NOT ${isConflict("n")} ${keepStored}`,
        );
        if (conflicting.length > 0) {
          const named = conflicting.slice(0, MAX_NAMED_CONTRACTS).join(", ");
          const more = conflicting.length - MAX_NAMED_CONTRACTS;
          problems.push(
            `${conflicting.length} contract(s) arrived more than once with different details and ` +
              `were not taken: ${named}${more > 0 ? ` and ${more} more` : ""}`,
          );
        }

        const next = await this.chainSize(`"${accepted}"`);
        if (next.contracts === 0) throw refuseAll("no usable contract, nothing was written");
        if (current !== null && next.contracts < current.contracts * MIN_CHAIN_FRACTION) {
          throw refuseAll(
            `stored chain kept: the new one has ${next.contracts} distinct contracts, ` +
              `the stored one ${current.contracts}; if the smaller chain is intended, ` +
              `move ${file} aside first`,
          );
        }

        // Copies of a row are the same data, so only contracts not taken count as dropped.
        const refused = await this.chainSize(
          `(SELECT DISTINCT * FROM "${staging}" AS n WHERE ${isConflict("n")})`,
        );
        const { rowCount } = await writeChainPartition(conn, {
          dataDir,
          ...partition,
          selectQuery: `SELECT * FROM "${accepted}" ORDER BY ticker`,
          quality: { inputRows: next.rows + refused.rows, droppedRows: refused.rows },
        });
        const incomplete = await this.incompleteAgainstPrevious(partition, next.contracts);
        if (incomplete) problems.push(incomplete);
        if (problems.length > 0) {
          throw new ChainRefusedError(partition, problems, {
            writtenRows: rowCount,
            refusedRows: refused.rows,
            saved: true,
          });
        }
        return { rowCount };
      } finally {
        await this.dropTable(accepted);
        await this.dropTable(conflicts);
      }
    });
  }

  /** Why a saved chain looks incomplete beside the previous stored session, or null. */
  private async incompleteAgainstPrevious(
    { underlying, date }: { underlying: string; date: string },
    contracts: number,
  ): Promise<string | null> {
    const dir = path.dirname(path.dirname(this.partitionFile(underlying, date)));
    const previous = listPartitionValues(dir, "date")
      .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && day < date && !isKnownNonTradingDay(day))
      .at(-1);
    if (previous === undefined) return null;
    try {
      const before = await this.chainSize(chainFileSql(this.partitionFile(underlying, previous)));
      if (contracts >= before.contracts * MIN_CHAIN_FRACTION) return null;
      return (
        `saved, but probably incomplete: ${contracts} distinct contracts, ` +
        `the previous stored session ${previous} has ${before.contracts}`
      );
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return `saved, but not compared: the chain of ${previous} could not be read (${why})`;
    }
  }

  /**
   * Filesystem-based chain probe — bypasses both the `market.option_chain`
   * view glob (~430ms per call) AND the `extract_statements` GC handle leak
   * that accumulates over long-running read workloads.
   * The chain partition path is deterministic, so the probe collapses to a
   * single `existsSync` syscall.
   */
  override async hasChain(underlying: string, date: string): Promise<boolean> {
    const partitionPath = path.join(
      resolveMarketDir(this.ctx.dataDir),
      "option_chain",
      `underlying=${underlying}`,
      `date=${date}`,
      "data.parquet",
    );
    return existsSync(partitionPath);
  }

  async readChain(underlying: string, date: string): Promise<ContractRow[]> {
    const partitionPath = path.join(
      resolveMarketDir(this.ctx.dataDir),
      "option_chain",
      `underlying=${underlying}`,
      `date=${date}`,
      "data.parquet",
    );
    if (existsSync(partitionPath)) {
      // Direct-parquet path: no params → no extract_statements leak, no view
      // glob overhead. SQL string is fully literal (path is from typed config,
      // not user input — no injection vector beyond the existing data dir).
      const sql = `SELECT underlying, date, ticker, contract_type, strike, expiration, dte, exercise_style
                     FROM read_parquet('${escapeSqlLiteral(partitionPath)}', hive_partitioning=true)
                     ORDER BY ticker`;
      const reader = await this.ctx.conn.runAndReadAll(sql);
      return reader.getRows().map((r) => ({
        underlying: String(r[0]),
        date: String(r[1]),
        ticker: String(r[2]),
        contract_type: String(r[3]) as ContractRow["contract_type"],
        strike: Number(r[4]),
        expiration: String(r[5]),
        dte: Number(r[6]),
        exercise_style: String(r[7]),
      }));
    }
    // A fresh archive has no view until its first publication. Preserve the
    // legacy date-only read path, but an absent partition is an empty chain.
    if (
      !existsSync(
        path.join(
          resolveMarketDir(this.ctx.dataDir),
          "option_chain",
          `date=${date}`,
          "data.parquet",
        ),
      )
    ) {
      return [];
    }
    // Builder inlines values; unbound runAndReadAll(sql) bypasses extract_statements.
    const { sql } = buildReadChainSQL(underlying, date);
    const reader = await this.ctx.conn.runAndReadAll(sql);
    return reader.getRows().map((r) => ({
      underlying: String(r[0]),
      date: String(r[1]),
      ticker: String(r[2]),
      contract_type: String(r[3]) as ContractRow["contract_type"],
      strike: Number(r[4]),
      expiration: String(r[5]),
      dte: Number(r[6]),
      exercise_style: String(r[7]),
    }));
  }

  override async readChainDates(underlying: string, dates: string[]): Promise<ContractRow[]> {
    if (dates.length === 0) return [];

    const marketDir = resolveMarketDir(this.ctx.dataDir);
    const directPaths: string[] = [];
    for (const date of dates) {
      const partitionPath = path.join(
        marketDir,
        "option_chain",
        `underlying=${underlying}`,
        `date=${date}`,
        "data.parquet",
      );
      if (existsSync(partitionPath)) directPaths.push(partitionPath);
    }
    if (directPaths.length === 0) {
      const hasLegacyPartition = dates.some((date) =>
        existsSync(path.join(marketDir, "option_chain", `date=${date}`, "data.parquet")),
      );
      return hasLegacyPartition ? super.readChainDates(underlying, dates) : [];
    }

    const fileList = directPaths.map((filePath) => `'${escapeSqlLiteral(filePath)}'`).join(", ");
    // Direct path: omit params arg entirely to bypass extract_statements
    // (parquet-quote-store.ts:327 has the full root-cause writeup).
    const reader = await this.ctx.conn.runAndReadAll(
      `SELECT underlying, date, ticker, contract_type, strike, expiration, dte, exercise_style
         FROM read_parquet([${fileList}], hive_partitioning=true)
         ORDER BY date, ticker`,
    );
    return reader.getRows().map((r) => ({
      underlying: String(r[0]),
      date: String(r[1]),
      ticker: String(r[2]),
      contract_type: String(r[3]) as ContractRow["contract_type"],
      strike: Number(r[4]),
      expiration: String(r[5]),
      dte: Number(r[6]),
      exercise_style: String(r[7]),
    }));
  }

  async getCoverage(underlying: string, from: string, to: string): Promise<CoverageReport> {
    const dir = path.join(
      resolveMarketDir(this.ctx.dataDir),
      "option_chain",
      `underlying=${underlying}`,
    );
    if (!existsSync(dir)) {
      return { earliest: null, latest: null, missingDates: [], totalDates: 0 };
    }
    const allDates = listPartitionValues(dir, "date");
    const dates = allDates.filter((d) => d >= from && d <= to);
    return {
      earliest: dates[0] ?? null,
      latest: dates[dates.length - 1] ?? null,
      missingDates: [],
      totalDates: dates.length,
    };
  }
}
