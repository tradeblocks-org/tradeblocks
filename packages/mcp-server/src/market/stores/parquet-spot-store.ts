/**
 * ParquetSpotStore — spot minute bars persisted as ticker-first Hive-partitioned
 * Parquet files (spot/ticker=X/date=Y/data.parquet).
 *
 * Writes flow through `writeSpotPartition` (Phase 1 typed helper); reads use
 * the shared SQL builders from `./spot-sql.ts` against the `market.spot`
 * view that `createMarketParquetViews` registers when partitions exist.
 * Coverage uses filesystem enumeration via `listPartitionValues` (D-26).
 *
 * D-02 reminder: no method body inspects `ctx.parquetMode` — the factory
 * chooses the backend once at construction and every method is monomorphic.
 */
import { existsSync } from "fs";
import * as path from "path";
import { SpotStore, assertMarketDataPresent, type SpotWriteOptions } from "./spot-store.ts";
import type { BarRow, CoverageReport } from "./types.ts";
import { listMissingXnysSessions, listXnysSessionPartitionValues } from "./coverage.ts";
import {
  resolveMarketDir,
  withMarketPartitionLock,
  writeSpotPartition,
} from "../../db/market-datasets.ts";
import { escapeSqlLiteral, readParquetFilesSql } from "../../utils/quote-parquet-projection.ts";
import { StoredDataKeptError, type PartitionImportOptions } from "../../db/parquet-writer.ts";

const DAILY_BAR_MINUTES = 1440;

/** Minute key of a stored bar; imported files may store seconds as well. */
const MINUTE_SQL = `substr(CAST(time AS VARCHAR), 1, 5)`;

/**
 * Bar size in minutes: the smallest step between two bars. Null for fewer than
 * two bars, where a daily bar and a lone minute bar look the same.
 */
export function inferBarMinutes(minutes: readonly string[]): number | null {
  const sorted = [...new Set(minutes)]
    .map((minute) => Number(minute.slice(0, 2)) * 60 + Number(minute.slice(3, 5)))
    .sort((left, right) => left - right);
  let step: number | null = null;
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i] - sorted[i - 1];
    if (step === null || gap < step) step = gap;
  }
  return step;
}

function describeBarSize(minutes: number | null): string {
  if (minutes === null) return "a single bar of unknown size";
  return minutes === DAILY_BAR_MINUTES ? "daily bars" : `${minutes}-minute bars`;
}

export class ParquetSpotStore extends SpotStore {
  async writeBars(
    ticker: string,
    date: string,
    bars: BarRow[],
    options: SpotWriteOptions = {},
  ): Promise<void> {
    if (bars.length === 0) return;

    // Defense-in-depth write-side filter (per-bar).
    //
    // Reject any bar whose OHLC contains a zero or non-finite price. These
    // come from provider outages, holiday responses, or partial sessions and
    // poison every downstream aggregate that touches them: market.spot_daily
    // (min(low) → 0), enriched indicators (RSI/ATR/EMA gradient blowups),
    // and Prior_Range_vs_ATR (Intraday_Range_Pct → ~100% when low=0). The
    // earlier guard rejected only ALL-zero batches, but real-world bad data
    // tends to be partial — a few zero rows mixed into an otherwise valid
    // session. We filter those rows here so the staging table never sees them.
    //
    // Weekend dates (Sat/Sun) carry no real market activity; if the provider
    // returns rows for them, they're junk regardless of price values. Reject
    // the entire write rather than persisting a partition that downstream
    // logic will never use legitimately.
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) {
      console.warn(
        `ParquetSpotStore.writeBars: skipping weekend write ` +
          `(ticker=${ticker} date=${date} rows=${bars.length})`,
      );
      return;
    }

    const cleanBars = bars.filter(
      (b) =>
        Number.isFinite(b.open) &&
        b.open > 0 &&
        Number.isFinite(b.high) &&
        b.high > 0 &&
        Number.isFinite(b.low) &&
        b.low > 0 &&
        Number.isFinite(b.close) &&
        b.close > 0,
    );
    const dropped = bars.length - cleanBars.length;
    if (dropped > 0) {
      console.warn(
        `ParquetSpotStore.writeBars: dropped ${dropped}/${bars.length} bars ` +
          `with zero/null/non-finite prices (ticker=${ticker} date=${date})`,
      );
    }
    if (cleanBars.length === 0) {
      console.warn(
        `ParquetSpotStore.writeBars: skipping write — all ${bars.length} bars ` +
          `filtered (ticker=${ticker} date=${date})`,
      );
      return;
    }
    bars = cleanBars;
    // A bar without a time is a daily bar; it is stored at 09:30.
    const barMinutes =
      options.barMinutes ?? (bars.some((b) => b.time == null) ? DAILY_BAR_MINUTES : undefined);
    const staging = `_spot_write_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await this.ctx.conn.run(
      `CREATE TEMP TABLE "${staging}" (
         ticker VARCHAR, date VARCHAR, time VARCHAR,
         open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE,
         bid DOUBLE, ask DOUBLE
       )`,
    );
    try {
      const placeholders = bars
        .map((_, i) => {
          const b = i * 9;
          return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9})`;
        })
        .join(", ");
      const params: unknown[] = bars.flatMap((b) => [
        ticker,
        date,
        b.time ?? "09:30",
        b.open,
        b.high,
        b.low,
        b.close,
        b.bid ?? null,
        b.ask ?? null,
      ]);
      await this.ctx.conn.run(
        `INSERT INTO "${staging}" VALUES ${placeholders}`,
        params as (string | number | boolean | null | bigint)[],
      );
      await this.mergeStaged(staging, ticker, date, bars.length, dropped, barMinutes);
    } finally {
      try {
        await this.ctx.conn.run(`DROP TABLE IF EXISTS "${staging}"`);
      } catch {
        /* best-effort */
      }
    }
  }

  async writeFromSelect(
    partition: { ticker: string; date: string },
    selectSql: string,
    options: PartitionImportOptions = {},
  ): Promise<{ rowCount: number }> {
    const { ticker, date } = partition;
    const file = this.partitionFile(ticker, date);
    return this.locked(ticker, date, async () => {
      const exists = existsSync(file);
      if (!exists || options.replaceExisting) {
        const before = exists ? await this.storedMinutes(file) : null;
        const { rowCount } = await writeSpotPartition(this.ctx.conn, {
          dataDir: this.ctx.dataDir,
          ticker,
          date,
          selectQuery: selectSql,
          quality: { kind: "writer-input-complete" },
        });
        if (before) {
          const kept = new Set(await this.storedMinutes(file));
          const removed = before.filter((minute) => !kept.has(minute));
          console.warn(
            `ParquetSpotStore.writeFromSelect: replaced stored bars on request ` +
              `(ticker=${ticker} date=${date}): ${before.length} stored minutes, now ${kept.size}; ` +
              `${removed.length} removed${removed.length > 0 ? ` (${removed.slice(0, 10).join(", ")}${removed.length > 10 ? ", ..." : ""})` : ""}`,
          );
        }
        return { rowCount };
      }
      const staging = `_spot_import_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      try {
        await this.ctx.conn.run(`CREATE TEMP TABLE "${staging}" AS ${selectSql}`);
        const reader = await this.ctx.conn.runAndReadAll(
          `SELECT COUNT(*)::BIGINT FROM "${staging}"`,
        );
        const rows = Number(reader.getRows()[0][0]);
        if (rows > 0) await this.mergeStaged(staging, ticker, date, rows, 0);
        return { rowCount: rows };
      } finally {
        await this.dropTable(staging);
      }
    });
  }

  private partitionFile(ticker: string, date: string): string {
    return path.join(
      resolveMarketDir(this.ctx.dataDir),
      "spot",
      `ticker=${ticker}`,
      `date=${date}`,
      "data.parquet",
    );
  }

  private locked<T>(ticker: string, date: string, operation: () => Promise<T>): Promise<T> {
    return withMarketPartitionLock(this.ctx.dataDir, "spot", { ticker, date }, operation);
  }

  private async distinctMinutes(from: string): Promise<string[]> {
    const reader = await this.ctx.conn.runAndReadAll(
      `SELECT DISTINCT ${MINUTE_SQL} AS minute FROM ${from} ORDER BY minute`,
    );
    return reader.getRows().map((row) => String(row[0]));
  }

  private storedMinutes(file: string): Promise<string[]> {
    return this.distinctMinutes(readParquetFilesSql([file]));
  }

  private async dropTable(name: string): Promise<void> {
    try {
      await this.ctx.conn.run(`DROP TABLE IF EXISTS "${name}"`);
    } catch {
      /* best-effort */
    }
  }

  /**
   * Merge the staged bars into the stored day by minute.
   *
   * Bar sizes are never mixed: bars of another or unknown size are only taken
   * when they cover every stored minute, which replaces the day. Otherwise the
   * stored day stays and `StoredDataKeptError` is thrown.
   */
  private async mergeStaged(
    staging: string,
    ticker: string,
    date: string,
    stagedRows: number,
    droppedRows: number,
    barMinutes?: number,
  ): Promise<void> {
    const { conn, dataDir } = this.ctx;
    const file = this.partitionFile(ticker, date);
    await this.locked(ticker, date, async () => {
      if (!existsSync(file)) {
        await writeSpotPartition(conn, {
          dataDir,
          ticker,
          date,
          selectQuery: `SELECT * FROM "${staging}"`,
          quality: { inputRows: stagedRows + droppedRows, droppedRows },
        });
        return;
      }
      const stored = await this.storedMinutes(file);
      const incoming = await this.distinctMinutes(`"${staging}"`);
      const arrived = new Set(incoming);
      const missing = stored.filter((minute) => !arrived.has(minute));
      const storedSize = inferBarMinutes(stored);
      const incomingSize = barMinutes ?? inferBarMinutes(incoming);
      if (missing.length > 0 && (storedSize === null || storedSize !== incomingSize)) {
        throw new StoredDataKeptError(
          `spot ticker=${ticker} date=${date}`,
          [
            {
              name: ticker,
              storedMinutes: stored.length,
              incomingMinutes: incoming.length,
              missingMinutes: missing.length,
              storedSource: describeBarSize(storedSize),
              incomingSource: describeBarSize(incomingSize),
            },
          ],
          0,
          stagedRows,
        );
      }
      // The stored minutes to keep are known, so a plain filter does; a join per day would
      // make a long re-import several times slower. A bar without a time is always kept.
      const keep = missing.map((minute) => `'${escapeSqlLiteral(minute)}'`).join(", ");
      const retained = `FROM ${readParquetFilesSql([file])}
        WHERE ${MINUTE_SQL} IN (${keep}) OR time IS NULL`;
      let retainedRows = 0;
      if (missing.length > 0) {
        const reader = await conn.runAndReadAll(`SELECT COUNT(*)::BIGINT ${retained}`);
        retainedRows = Number(reader.getRows()[0][0]);
      }
      await writeSpotPartition(conn, {
        dataDir,
        ticker,
        date,
        // Stored files may lack a column the new rows have, or hold an extra one.
        selectQuery:
          retainedRows === 0
            ? `SELECT * FROM "${staging}"`
            : `SELECT * FROM (
                SELECT * FROM "${staging}" UNION ALL BY NAME SELECT * ${retained}
              ) ORDER BY time`,
        quality: { inputRows: stagedRows + retainedRows + droppedRows, droppedRows },
      });
    });
  }

  async readBars(ticker: string, from: string, to: string, upperEt?: string): Promise<BarRow[]> {
    const direct = this.buildDirectParquetReadBarsSQL(
      ticker,
      from,
      to,
      upperEt === undefined ? undefined : { upperEt },
    );
    // Canonical Parquet reads must never fall back to the global view glob:
    // that glob can include a weekday holiday partition which is outside the
    // XNYS manifest authority. No eligible file means no canonical rows.
    if (direct === null) {
      assertMarketDataPresent(this.ctx);
      return [];
    }
    const { sql } = direct;
    const reader = await this.ctx.conn.runAndReadAll(sql);
    return reader.getRows().map((r) => ({
      ticker: String(r[0]),
      date: String(r[1]),
      time: String(r[2]),
      open: Number(r[3]),
      high: Number(r[4]),
      low: Number(r[5]),
      close: Number(r[6]),
      bid: r[7] == null ? undefined : Number(r[7]),
      ask: r[8] == null ? undefined : Number(r[8]),
      volume: 0,
    }));
  }

  async readDailyBars(ticker: string, from: string, to: string): Promise<BarRow[]> {
    const direct = this.buildDirectParquetReadBarsSQL(ticker, from, to, { dailyAgg: true });
    if (direct === null) {
      assertMarketDataPresent(this.ctx);
      return [];
    }
    const { sql } = direct;
    const reader = await this.ctx.conn.runAndReadAll(sql);
    return reader.getRows().map((r) => ({
      ticker: String(r[0]),
      date: String(r[1]),
      time: "09:30",
      open: Number(r[2]),
      high: Number(r[3]),
      low: Number(r[4]),
      close: Number(r[5]),
      bid: r[6] == null ? undefined : Number(r[6]),
      ask: r[7] == null ? undefined : Number(r[7]),
      volume: 0,
    }));
  }

  async getCoverage(ticker: string, from: string, to: string): Promise<CoverageReport> {
    const tickerDir = path.join(resolveMarketDir(this.ctx.dataDir), "spot", `ticker=${ticker}`);
    // An absent folder lists as no partitions, so every session is missing.
    const dates = listXnysSessionPartitionValues(tickerDir, from, to);
    if (dates.length === 0) assertMarketDataPresent(this.ctx);
    return {
      earliest: dates[0] ?? null,
      latest: dates[dates.length - 1] ?? null,
      missingDates: listMissingXnysSessions(dates, from, to),
      totalDates: dates.length,
    };
  }
}
