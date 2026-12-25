/**
 * ParquetQuoteStore — option minute NBBO quotes persisted as underlying-first
 * Hive-partitioned Parquet files
 * (option_quote_minutes/underlying=X/date=Y/data.parquet).
 *
 * D-06 / D-08: readQuotes accepts a batch of OCC tickers plus a date range and
 * returns Map<occTicker, QuoteRow[]> with timestamp-sorted values per
 * contract. Matches the primary multi-ticker consumer pattern (bulk
 * `ticker IN (...) AND date BETWEEN ...` → group-by-ticker).
 *
 * D-07 / Pitfall 4: all OCC tickers in a single call MUST resolve to the same
 * underlying. First-iteration behavior is to throw a clear error naming both
 * conflicting tickers — consumers must group reads by underlying themselves.
 *
 * D-02 reminder: no method body inspects `ctx.parquetMode`.
 */
import { existsSync } from "fs";
import * as path from "path";
import { QuoteStore } from "./quote-store.ts";
import { assertMarketDataPresent } from "./spot-store.ts";
import type {
  QuoteRow,
  CoverageReport,
  ReadWindowParams,
  WindowQuoteRow,
  GreekColumn,
} from "./types.ts";
import { listMissingXnysSessions, listXnysSessionPartitionValues } from "./coverage.ts";
import { isXnysSessionDate } from "../provenance/xnys-session-calendar.ts";
import {
  resolveMarketDir,
  withMarketPartitionLock,
  writeQuoteMinutesPartition,
} from "../../db/market-datasets.ts";
import { StoredDataKeptError, type PartitionImportOptions } from "../../db/parquet-writer.ts";
import { OPTION_QUOTE_MID_GREEKS_GAMMA_SOURCE } from "../../utils/providers/thetadata/quote-mid-greeks.ts";
import { extractRoot } from "../tickers/resolver.ts";
import {
  describeQueryColumns,
  describeReadParquetColumns,
  escapeSqlLiteral,
  quoteParquetCanonicalProjection,
  quoteParquetCanonicalWriteProjection,
  readParquetFilesSql,
  readWindowGreekProjection,
} from "../../utils/quote-parquet-projection.ts";

function parseQuoteRow(row: unknown[]): QuoteRow {
  const occ = String(row[2]);
  const date = String(row[1]);
  const time = String(row[3]);
  return {
    occ_ticker: occ,
    timestamp: `${date} ${time}`,
    bid: Number(row[4]),
    ask: Number(row[5]),
    source: row[8] == null ? null : (String(row[8]) as QuoteRow["source"]),
    delta: row[9] == null ? null : Number(row[9]),
    gamma: row[10] == null ? null : Number(row[10]),
    theta: row[11] == null ? null : Number(row[11]),
    vega: row[12] == null ? null : Number(row[12]),
    iv: row[13] == null ? null : Number(row[13]),
    greeks_source: row[14] == null ? null : (String(row[14]) as QuoteRow["greeks_source"]),
    greeks_revision: row[15] == null ? null : Number(row[15]),
    rate_type: row[16] == null ? null : String(row[16]),
    rate_value: row[17] == null ? null : Number(row[17]),
    gamma_source: row[18] == null ? null : String(row[18]),
  };
}

function checkWritableXnysDate(date: string): "open" | "closed" | "invalid" {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "invalid";
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return "invalid";
  }
  try {
    return isXnysSessionDate(date) ? "open" : "closed";
  } catch (error) {
    // Out-of-horizon historical/future dates remain writable; only known
    // closures within the bounded XNYS calendar revision are rejected.
    if (error instanceof RangeError) return "open";
    return "invalid";
  }
}

function isValidQuotePrice(q: QuoteRow): boolean {
  return (
    Number.isFinite(q.bid) && q.bid >= 0 && Number.isFinite(q.ask) && q.ask > 0 && q.bid <= q.ask
  );
}

/** Minute key; imported files may store seconds as well. */
const MINUTE_SQL = `substr(CAST(time AS VARCHAR), 1, 5)`;

/**
 * Vendor a row names, or NULL. The same evidence as `quoteMinuteTiming`:
 * `source = 'nbbo'` is written for both vendors, so it names neither.
 */
const VENDOR_SQL = `CASE
  WHEN source = 'synth_close' OR greeks_source = 'massive' THEN 'massive'
  WHEN greeks_source = 'thetadata' OR gamma_source = '${OPTION_QUOTE_MID_GREEKS_GAMMA_SOURCE}'
    THEN 'thetadata' END`;

/**
 * One row per contract with the vendor and quote type its rows name. Not every
 * row of a download names its vendor, so the named values speak for all.
 * `single` is false when a contract already holds more than one of either.
 */
function contractSourcesSql(rows: string): string {
  return `SELECT ticker, COUNT(*) AS row_count, COUNT(DISTINCT minute) AS minutes,
                 COALESCE(string_agg(DISTINCT vendor, '+' ORDER BY vendor), 'unlabelled vendor')
                   || '/' ||
                 COALESCE(string_agg(DISTINCT source, '+' ORDER BY source), 'unlabelled type')
                   AS label,
                 COUNT(DISTINCT vendor) <= 1 AND COUNT(DISTINCT source) <= 1 AS single
            FROM ${rows} GROUP BY ticker`;
}

export class ParquetQuoteStore extends QuoteStore {
  async writeQuotes(underlying: string, date: string, quotes: QuoteRow[]): Promise<void> {
    if (quotes.length === 0) return;

    const dateStatus = checkWritableXnysDate(date);
    if (dateStatus === "closed") {
      console.warn(
        `ParquetQuoteStore.writeQuotes: skipping closed XNYS session date ` +
          `(underlying=${underlying} date=${date} rows=${quotes.length})`,
      );
      return;
    }
    if (dateStatus === "invalid") {
      console.warn(
        `ParquetQuoteStore.writeQuotes: skipping invalid date ` +
          `(underlying=${underlying} date=${date} rows=${quotes.length})`,
      );
      return;
    }

    const cleanQuotes = quotes.filter(isValidQuotePrice);
    const dropped = quotes.length - cleanQuotes.length;
    if (dropped > 0) {
      console.warn(
        `ParquetQuoteStore.writeQuotes: dropped ${dropped}/${quotes.length} invalid quotes ` +
          `(underlying=${underlying} date=${date})`,
      );
    }
    if (cleanQuotes.length === 0) {
      console.warn(
        `ParquetQuoteStore.writeQuotes: skipping write — all ${quotes.length} quotes filtered ` +
          `(underlying=${underlying} date=${date})`,
      );
      return;
    }

    // Append rows via DuckDBAppender (typed per-column, no SQL parse overhead)
    // rather than a parameterized INSERT with O(N) placeholders — the latter
    // forces DuckDB to parse a multi-megabyte SQL statement before a single
    // row lands, which was the dominant wall-clock cost on a 5M-row SPX day.
    const staging = `_quote_write_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    // Greeks persist as REAL (FLOAT32): Black-Scholes outputs sit well within
    // single-precision range, and the 4-byte-per-column layout halves per-row
    // greek cost in parquet — a full SPX backfill under DOUBLE would blow the
    // 250GB archive budget; under REAL it fits comfortably.
    await this.ctx.conn.run(
      `CREATE TEMP TABLE "${staging}" (
         underlying VARCHAR, date VARCHAR, ticker VARCHAR, time VARCHAR,
         bid DOUBLE, ask DOUBLE, mid DOUBLE,
         last_updated_ns BIGINT, source VARCHAR,
         delta REAL, gamma REAL, theta REAL, vega REAL, iv REAL,
         greeks_source VARCHAR, greeks_revision INTEGER,
         rate_type VARCHAR, rate_value DOUBLE, gamma_source VARCHAR
       )`,
    );
    try {
      const appender = await this.ctx.conn.createAppender(staging);
      try {
        for (const q of cleanQuotes) {
          // QuoteRow.timestamp is "YYYY-MM-DD HH:MM" — split into date/time.
          // If the timestamp omits the time (legacy producers), default to 09:30.
          const spaceIdx = q.timestamp.indexOf(" ");
          const qdate = spaceIdx === -1 ? date : q.timestamp.slice(0, spaceIdx);
          const qtime = spaceIdx === -1 ? "09:30" : q.timestamp.slice(spaceIdx + 1);
          appender.appendVarchar(underlying);
          appender.appendVarchar(qdate);
          appender.appendVarchar(q.occ_ticker);
          appender.appendVarchar(qtime);
          appender.appendDouble(q.bid);
          appender.appendDouble(q.ask);
          appender.appendDouble((q.bid + q.ask) / 2);
          appender.appendNull(); // last_updated_ns — not tracked in QuoteRow
          if (q.source == null) appender.appendNull();
          else appender.appendVarchar(q.source);
          if (q.delta == null) appender.appendNull();
          else appender.appendFloat(q.delta);
          if (q.gamma == null) appender.appendNull();
          else appender.appendFloat(q.gamma);
          if (q.theta == null) appender.appendNull();
          else appender.appendFloat(q.theta);
          if (q.vega == null) appender.appendNull();
          else appender.appendFloat(q.vega);
          if (q.iv == null) appender.appendNull();
          else appender.appendFloat(q.iv);
          if (q.greeks_source == null) appender.appendNull();
          else appender.appendVarchar(q.greeks_source);
          if (q.greeks_revision == null) appender.appendNull();
          else appender.appendInteger(q.greeks_revision);
          if (q.rate_type == null) appender.appendNull();
          else appender.appendVarchar(q.rate_type);
          if (q.rate_value == null) appender.appendNull();
          else appender.appendDouble(q.rate_value);
          if (q.gamma_source == null) appender.appendNull();
          else appender.appendVarchar(q.gamma_source);
          appender.endRow();
        }
        appender.flushSync();
      } finally {
        appender.closeSync();
      }
      await this.mergeStaged(staging, underlying, date, cleanQuotes.length, dropped);
    } finally {
      try {
        await this.ctx.conn.run(`DROP TABLE IF EXISTS "${staging}"`);
      } catch {
        /* best-effort */
      }
    }
  }

  async writeFromSelect(
    partition: { underlying: string; date: string },
    selectSql: string,
    options: PartitionImportOptions = {},
  ): Promise<{ rowCount: number }> {
    const { underlying, date } = partition;
    const columns = await describeQueryColumns(this.ctx.conn, selectSql);
    // Force REAL greeks on write regardless of source type — keeps parquet
    // footprint half-size vs DOUBLE without depending on upstream producers
    // to cast correctly.
    const projection = quoteParquetCanonicalWriteProjection(columns, "q");
    const selectQuery = `SELECT ${projection} FROM (${selectSql}) AS q`;
    const file = this.partitionFile(underlying, date);
    return this.locked(underlying, date, async () => {
      const exists = existsSync(file);
      if (!exists || options.replaceExisting) {
        const before = exists ? await this.partitionSize(file) : null;
        const { rowCount } = await writeQuoteMinutesPartition(this.ctx.conn, {
          dataDir: this.ctx.dataDir,
          underlying,
          date,
          selectQuery,
          quality: { kind: "writer-input-complete" },
        });
        if (before) {
          const after = await this.partitionSize(file);
          console.warn(
            `ParquetQuoteStore.writeFromSelect: replaced stored quotes on request ` +
              `(underlying=${underlying} date=${date}): removed ${before.rows} rows of ` +
              `${before.contracts} contracts, wrote ${after.rows} rows of ${after.contracts}`,
          );
        }
        return { rowCount };
      }
      const staging = `_quote_import_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      try {
        await this.ctx.conn.run(`CREATE TEMP TABLE "${staging}" AS ${selectQuery}`);
        const rows = await this.countRows(`"${staging}"`);
        if (rows > 0) await this.mergeStaged(staging, underlying, date, rows, 0);
        return { rowCount: rows };
      } finally {
        await this.dropTable(staging);
      }
    });
  }

  private partitionFile(underlying: string, date: string): string {
    return path.join(
      resolveMarketDir(this.ctx.dataDir),
      "option_quote_minutes",
      `underlying=${underlying}`,
      `date=${date}`,
      "data.parquet",
    );
  }

  private locked<T>(underlying: string, date: string, operation: () => Promise<T>): Promise<T> {
    return withMarketPartitionLock(
      this.ctx.dataDir,
      "option_quote_minutes",
      { underlying, date },
      operation,
    );
  }

  private async countRows(from: string): Promise<number> {
    const reader = await this.ctx.conn.runAndReadAll(`SELECT COUNT(*)::BIGINT FROM ${from}`);
    return Number(reader.getRows()[0][0]);
  }

  private async partitionSize(file: string): Promise<{ rows: number; contracts: number }> {
    const reader = await this.ctx.conn.runAndReadAll(
      `SELECT COUNT(*)::BIGINT, COUNT(DISTINCT ticker)::BIGINT FROM ${readParquetFilesSql([file])}`,
    );
    const [rows, contracts] = reader.getRows()[0];
    return { rows: Number(rows), contracts: Number(contracts) };
  }

  private async dropTable(name: string): Promise<void> {
    try {
      await this.ctx.conn.run(`DROP TABLE IF EXISTS "${name}"`);
    } catch {
      /* best-effort */
    }
  }

  /**
   * Merge the staged rows into the stored partition by contract and minute.
   *
   * Sources are never mixed inside a contract: readers such as
   * `quoteMinuteTiming` judge a contract's whole day by its labelled rows. A
   * contract is accepted when it is new, when it covers every stored minute, or
   * when both sides name the same single vendor and quote type (or neither
   * names one). Anything else keeps its stored rows and is reported by throwing
   * after the accepted contracts are saved.
   */
  private async mergeStaged(
    staging: string,
    underlying: string,
    date: string,
    stagedRows: number,
    droppedRows: number,
  ): Promise<void> {
    const { conn, dataDir } = this.ctx;
    const file = this.partitionFile(underlying, date);
    const decisions = `${staging}_contracts`;
    await this.locked(underlying, date, async () => {
      const write = (selectQuery: string, written: number, notWritten: number) =>
        writeQuoteMinutesPartition(conn, {
          dataDir,
          underlying,
          date,
          selectQuery,
          quality:
            notWritten === 0
              ? { kind: "writer-input-complete" }
              : { inputRows: written + notWritten, droppedRows: notWritten },
        });
      if (!existsSync(file)) {
        await write(`SELECT * FROM "${staging}"`, stagedRows, droppedRows);
        return;
      }

      const source = readParquetFilesSql([file]);
      const columns = await describeQueryColumns(conn, `SELECT * FROM ${source}`);
      // Do not cast retained greeks to REAL: legacy DOUBLE values must survive unchanged.
      const projection = quoteParquetCanonicalProjection(columns, "q");
      try {
        await conn.run(
          `CREATE TEMP TABLE "${decisions}" AS
           WITH incoming_rows AS (
             SELECT ticker, ${MINUTE_SQL} AS minute, source, ${VENDOR_SQL} AS vendor
               FROM "${staging}"
           ), stored_rows AS (
             SELECT ticker, ${MINUTE_SQL} AS minute, source, ${VENDOR_SQL} AS vendor
               FROM (SELECT ${projection} FROM ${source} AS q
                      WHERE q.ticker IN (SELECT ticker FROM "${staging}"))
           ), incoming AS (${contractSourcesSql("incoming_rows")}),
           stored AS (${contractSourcesSql("stored_rows")}),
           missing AS (
             SELECT s.ticker, COUNT(DISTINCT s.minute) AS minutes
               FROM stored_rows AS s
              WHERE NOT EXISTS (
                SELECT 1 FROM incoming_rows AS i
                 WHERE i.ticker = s.ticker AND i.minute = s.minute)
              GROUP BY s.ticker
           )
           SELECT i.ticker, i.row_count, i.minutes AS incoming_minutes, i.label AS incoming_label,
                  s.minutes AS stored_minutes, s.label AS stored_label,
                  COALESCE(m.minutes, 0) AS missing_minutes,
                  (s.ticker IS NULL OR m.ticker IS NULL
                    OR (i.single AND s.single AND i.label = s.label)) AS accepted
             FROM incoming AS i
             LEFT JOIN stored AS s ON s.ticker = i.ticker
             LEFT JOIN missing AS m ON m.ticker = i.ticker`,
        );
        const refused = (
          await conn.runAndReadAll(
            `SELECT ticker, stored_minutes, incoming_minutes, missing_minutes, stored_label,
                    incoming_label, row_count
               FROM "${decisions}" WHERE NOT accepted ORDER BY ticker`,
          )
        ).getRows();
        const refusedRows = refused.reduce((sum, row) => sum + Number(row[6]), 0);
        const acceptedRows = stagedRows - refusedRows;
        if (acceptedRows > 0) {
          const accepted = `SELECT ticker FROM "${decisions}" WHERE accepted`;
          const retained = `FROM ${source} AS q
            WHERE NOT EXISTS (
              SELECT 1 FROM "${staging}" AS n
               WHERE n.ticker = q.ticker
                 AND substr(CAST(n.time AS VARCHAR), 1, 5) = substr(CAST(q.time AS VARCHAR), 1, 5)
                 AND n.ticker IN (${accepted}))`;
          const notWritten = droppedRows + refusedRows;
          const retainedRows =
            notWritten === 0
              ? 0
              : Number(
                  (await conn.runAndReadAll(`SELECT COUNT(*)::BIGINT ${retained}`)).getRows()[0][0],
                );
          await write(
            `SELECT * FROM "${staging}" WHERE ticker IN (${accepted})
             UNION ALL SELECT ${projection} ${retained}`,
            acceptedRows + retainedRows,
            notWritten,
          );
        }
        if (refused.length > 0) {
          throw new StoredDataKeptError(
            `quotes underlying=${underlying} date=${date}`,
            refused.map((row) => ({
              name: String(row[0]),
              storedMinutes: Number(row[1]),
              incomingMinutes: Number(row[2]),
              missingMinutes: Number(row[3]),
              storedSource: String(row[4]),
              incomingSource: String(row[5]),
            })),
            acceptedRows,
            refusedRows,
          );
        }
      } finally {
        await this.dropTable(decisions);
      }
    });
  }

  async readQuotes(
    occTickers: string[],
    from: string,
    to: string,
    neededGreeks?: ReadonlyArray<GreekColumn>,
  ): Promise<Map<string, QuoteRow[]>> {
    if (occTickers.length === 0) return new Map();
    // D-07: validate all tickers resolve to the same underlying BEFORE any SQL
    // runs. A mixed batch is almost always a bug in the caller; surface it
    // with both conflicting OCC tickers + resolved underlyings for debugging.
    const firstUnderlying = this.ctx.tickers.resolve(extractRoot(occTickers[0]));
    for (const t of occTickers) {
      const u = this.ctx.tickers.resolve(extractRoot(t));
      if (u !== firstUnderlying) {
        throw new Error(
          `QuoteStore.readQuotes: mixed underlyings in batch — ` +
            `${occTickers[0]} resolves to ${firstUnderlying}, ${t} resolves to ${u}. ` +
            `Consumers must group reads by underlying.`,
        );
      }
    }
    const underlyingDir = path.join(
      resolveMarketDir(this.ctx.dataDir),
      "option_quote_minutes",
      `underlying=${firstUnderlying}`,
    );
    const files = listXnysSessionPartitionValues(underlyingDir, from, to)
      .map((date) => path.join(underlyingDir, `date=${date}`, "data.parquet"))
      .filter((filePath) => existsSync(filePath));
    if (files.length === 0) {
      assertMarketDataPresent(this.ctx);
      return new Map();
    }

    const source = readParquetFilesSql(files);
    const columns = await describeReadParquetColumns(this.ctx.conn, source);
    const projection = quoteParquetCanonicalProjection(columns, "q", neededGreeks);
    // Inline every value as a SQL literal and call the unbound
    // runAndReadAll(sql) form — the bound (sql, values) path routes through
    // node_bindings.extract_statements, which leaks a non-destroyable handle
    // per call and eventually throws "Failed to execute prepared statement"
    // under sustained read load. See readWindow below for the full writeup.
    const fromLit = `'${escapeSqlLiteral(from)}'`;
    const toLit = `'${escapeSqlLiteral(to)}'`;
    const tickerList = occTickers.map((t) => `'${escapeSqlLiteral(t)}'`).join(", ");
    const reader = await this.ctx.conn.runAndReadAll(
      `SELECT ${projection}
         FROM ${source} AS q
        WHERE q.date >= ${fromLit}
          AND q.date <= ${toLit}
          AND q.ticker IN (${tickerList})
        ORDER BY q.ticker, q.date, q.time`,
    );
    const out = new Map<string, QuoteRow[]>();
    for (const row of reader.getRows()) {
      const qr = parseQuoteRow(row);
      const occ = qr.occ_ticker;
      let arr = out.get(occ);
      if (!arr) {
        arr = [];
        out.set(occ, arr);
      }
      arr.push(qr);
    }
    return out;
  }

  override async readQuotesBulk(
    tickersByDate: Map<string, Set<string>>,
    timeStart: string,
    timeEnd: string,
    neededGreeks?: ReadonlyArray<GreekColumn>,
  ): Promise<Map<string, QuoteRow[]>> {
    const out = new Map<string, QuoteRow[]>();
    if (tickersByDate.size === 0) return out;

    const perf = process.env.QUOTE_STORE_PERF_DEBUG === "1";
    const marketDir = resolveMarketDir(this.ctx.dataDir);

    for (const [underlying, perDate] of this.groupTickersByUnderlying(tickersByDate)) {
      const occUnion = new Set<string>();
      const filePaths: string[] = [];
      const wantedPairs: string[] = [];

      for (const [date, occs] of perDate) {
        if (occs.size === 0) continue;
        const partitionPath = path.join(
          marketDir,
          "option_quote_minutes",
          `underlying=${underlying}`,
          `date=${date}`,
          "data.parquet",
        );
        if (!existsSync(partitionPath)) continue;
        filePaths.push(partitionPath);
        for (const occ of occs) {
          occUnion.add(occ);
          wantedPairs.push(`('${escapeSqlLiteral(date)}', '${escapeSqlLiteral(occ)}')`);
        }
      }

      if (filePaths.length === 0 || wantedPairs.length === 0) continue;

      const source = readParquetFilesSql(filePaths);
      const columns = await describeReadParquetColumns(this.ctx.conn, source);
      const projection = quoteParquetCanonicalProjection(columns, "q", neededGreeks);
      // Time bounds inlined as SQL literals so the call takes the unbound
      // runAndReadAll(sql) path (the (date, ticker) VALUES are already inlined
      // above). The bound form leaks an extract_statements handle per call —
      // see readWindow for the full root-cause writeup.
      const timeStartLit = `'${escapeSqlLiteral(timeStart)}'`;
      const timeEndLit = `'${escapeSqlLiteral(timeEnd)}'`;
      const sql = `WITH wanted(date, ticker) AS (
                     VALUES ${wantedPairs.join(", ")}
                   )
                   SELECT ${projection}
                   FROM ${source} AS q
                   JOIN wanted AS w
                     ON q.date = w.date AND q.ticker = w.ticker
                   WHERE q.time >= ${timeStartLit} AND q.time <= ${timeEndLit}
                   ORDER BY q.ticker, q.date, q.time`;

      const queryStart = perf ? Date.now() : 0;
      const reader = await this.ctx.conn.runAndReadAll(sql);
      const rows = reader.getRows();
      if (perf) {
        console.log(
          `    [P] readQuotesBulk underlying=${underlying} dates=${filePaths.length} ` +
            `tickers=${occUnion.size} rows=${rows.length} queryMs=${Date.now() - queryStart}`,
        );
      }
      for (const row of rows) {
        const quote = parseQuoteRow(row);
        const occ = quote.occ_ticker;
        const bucket = out.get(occ);
        if (bucket) bucket.push(quote);
        else out.set(occ, [quote]);
      }
    }

    if (out.size === 0) assertMarketDataPresent(this.ctx);
    return out;
  }

  /**
   * Read every option-quote row whose contract falls inside the union of the
   * supplied leg envelopes, between `timeStart` and `timeEnd` inclusive on a
   * single (underlying, date) partition. Joins back to the date's
   * `option_chain` partition for `contract_type`, `strike`, `expiration`,
   * `dte` so the caller doesn't OCC-parse. Greeks (delta/gamma/theta/vega/iv)
   * project as-is from the quote partition — null when not stored.
   *
   * Returns `[]` when `legEnvelopes` is empty (D-06 short-circuit pattern) or
   * when the requested (underlying, date) partition's quote / chain Parquet
   * file does not exist on disk. The OCC-parsing fallback used elsewhere when
   * `option_chain` is absent is intentionally NOT included — the entry
   * pipeline assumes chain coverage.
   */
  async readWindow(params: ReadWindowParams): Promise<WindowQuoteRow[]> {
    const { underlying, date, timeStart, timeEnd, legEnvelopes, neededGreeks } = params;
    if (legEnvelopes.length === 0) return [];

    const marketDir = resolveMarketDir(this.ctx.dataDir);
    const quoteFile = path.join(
      marketDir,
      "option_quote_minutes",
      `underlying=${underlying}`,
      `date=${date}`,
      "data.parquet",
    );
    const chainFile = path.join(
      marketDir,
      "option_chain",
      `underlying=${underlying}`,
      `date=${date}`,
      "data.parquet",
    );
    if (!existsSync(quoteFile) || !existsSync(chainFile)) {
      assertMarketDataPresent(this.ctx);
      return [];
    }

    const quoteSrc = readParquetFilesSql([quoteFile]);
    const chainSrc = readParquetFilesSql([chainFile]);

    // CRITICAL — DO NOT re-introduce parameterized binds here. Every call to
    // `runAndReadAll(sql, values)` goes through `node_bindings.extract_statements`
    // which returns a C++ handle with NO destroy method on its JS wrapper
    // (`DuckDBExtractedStatements` only has a constructor — see
    // `node_modules/@duckdb/node-api/lib/DuckDBExtractedStatements.js`). The
    // handles only release on JS GC. Because each ParquetQuoteStore.readWindow
    // embeds unique partition file paths as SQL literals, every call has
    // distinct SQL text → DuckDB caches a separate plan per call → on long
    // read workloads (~600+ calls) extract_statements handles outpace GC and
    // the driver throws `Failed to execute prepared statement` mid-run.
    //
    // The unbound `runAndReadAll(sql)` path takes `node_bindings.query()`
    // directly with no extract_statements step, so we inline every value
    // (timeStart, timeEnd, contractType, dte*, strike*) as a SQL literal.
    // Inputs are typed config (string-union / number) sourced from
    // in-process strategy definitions — no SQL injection vector.
    //
    // Phase-2 perf: project only what downstream consumers read. `underlying`
    // and `date` are pinned by the partition file paths above; `mid` is
    // derived as `(bid + ask) / 2` in `toMinuteQuoteRow`.
    const safeTimeStart = `'${escapeSqlLiteral(timeStart)}'`;
    const safeTimeEnd = `'${escapeSqlLiteral(timeEnd)}'`;
    const disjuncts: string[] = legEnvelopes.map((env) => {
      const ct = `'${escapeSqlLiteral(env.contractType)}'`;
      let clause = `(b.contract_type = ${ct} AND b.dte BETWEEN ${env.dteMin} AND ${env.dteMax}`;
      if (env.strikeMin != null) clause += ` AND b.strike >= ${env.strikeMin}`;
      if (env.strikeMax != null) clause += ` AND b.strike <= ${env.strikeMax}`;
      clause += ")";
      return clause;
    });

    // Opt-in greek trim: when `neededGreeks` is present the projection emits
    // NULL::DOUBLE for the unrequested greeks so DuckDB neither scans them from
    // Parquet nor marshals real values across to JS; row positions are
    // unchanged. Absent ⇒ `q.delta, q.gamma, q.theta, q.vega, q.iv`, identical
    // to the historic full read.
    const greekProjection = readWindowGreekProjection("q", neededGreeks);

    const sql = `
      WITH band AS (
        SELECT DISTINCT ticker, contract_type, strike, expiration, dte
          FROM ${chainSrc} AS b
         WHERE ${disjuncts.join(" OR ")}
      )
      SELECT q.ticker, q.time,
             b.contract_type, b.strike, b.expiration, b.dte,
             q.bid, q.ask,
             ${greekProjection}, q.greeks_source
        FROM ${quoteSrc} AS q
        JOIN band b ON q.ticker = b.ticker
       WHERE q.time BETWEEN ${safeTimeStart} AND ${safeTimeEnd}
    `;

    const reader = await this.ctx.conn.runAndReadAll(sql);
    return reader.getRows().map((r) => {
      const row: WindowQuoteRow = {
        ticker: String(r[0]),
        time: String(r[1]),
        contract_type: String(r[2]) as "call" | "put",
        strike: Number(r[3]),
        expiration: String(r[4]),
        dte: Number(r[5]),
        bid: Number(r[6]),
        ask: Number(r[7]),
        delta: r[8] == null ? null : Number(r[8]),
        gamma: r[9] == null ? null : Number(r[9]),
        theta: r[10] == null ? null : Number(r[10]),
        vega: r[11] == null ? null : Number(r[11]),
        iv: r[12] == null ? null : Number(r[12]),
        greeks_source: r[13] == null ? null : (String(r[13]) as WindowQuoteRow["greeks_source"]),
      };
      if (neededGreeks !== undefined) row.projectedGreeks = neededGreeks;
      return row;
    });
  }

  async readPartitionMinutes(
    partition: string,
    date: string,
    occTickers: string[],
    timeTo: string,
  ): Promise<
    { ticker: string; time: string; bid: number | null; ask: number | null; mid: number | null }[]
  > {
    const file = path.join(
      resolveMarketDir(this.ctx.dataDir),
      "option_quote_minutes",
      `underlying=${partition}`,
      `date=${date}`,
      "data.parquet",
    );
    if (occTickers.length === 0 || !existsSync(file)) return [];
    const source = readParquetFilesSql([file]);
    const columns = await describeReadParquetColumns(this.ctx.conn, source);
    const mid = columns.has("mid") ? "q.mid" : "(q.bid + q.ask) / 2";
    const tickerList = occTickers.map((t) => `'${escapeSqlLiteral(t)}'`).join(", ");
    const reader = await this.ctx.conn.runAndReadAll(
      `SELECT q.ticker, q.time, q.bid, q.ask, ${mid}
         FROM ${source} AS q
        WHERE q.ticker IN (${tickerList}) AND q.time <= '${escapeSqlLiteral(timeTo)}'
        ORDER BY q.ticker, q.time`,
    );
    const num = (x: unknown) => (x == null ? null : Number(x));
    return reader.getRows().map((r) => ({
      ticker: String(r[0]),
      time: String(r[1]),
      bid: num(r[2]),
      ask: num(r[3]),
      mid: num(r[4]),
    }));
  }

  async getCoverage(underlying: string, from: string, to: string): Promise<CoverageReport> {
    const dir = path.join(
      resolveMarketDir(this.ctx.dataDir),
      "option_quote_minutes",
      `underlying=${underlying}`,
    );
    // An absent folder lists as no partitions, so every session is missing.
    const dates = listXnysSessionPartitionValues(dir, from, to);
    if (dates.length === 0) assertMarketDataPresent(this.ctx);
    return {
      earliest: dates[0] ?? null,
      latest: dates[dates.length - 1] ?? null,
      missingDates: listMissingXnysSessions(dates, from, to),
      totalDates: dates.length,
    };
  }
}
