#!/usr/bin/env node
/**
 * Production daily option open-interest backfill driver.
 *
 * Fetches daily open interest from ThetaData MDDS and writes it to the
 * canonical parquet store (market/option_oi_daily/underlying=X/date=Y/data.parquet),
 * one parquet partition per (underlying, date).
 *
 * Fetch shape (live-profiled prescription — DO NOT change without re-profiling):
 *   - Expiration WILDCARD ("*") + weekly date-range chunks. One wildcard stream
 *     per root per chunk. Profiled: wildcard+1day ~14.7k rows/2.6s,
 *     wildcard+5day ~1.5s/day. Single-expiration+range TIMES OUT (>120s/month);
 *     NEVER iterate per-expiration over a range.
 *
 * Checkpointing & resume:
 *   - Each completed chunk's per-date partitions are written before moving to
 *     the next chunk, so a crash resumes from the last completed chunk.
 *   - A chunk is skipped (no fetch) only when every weekday partition already
 *     holds the root being fetched. Roots can share a partition (SPXW and SPX),
 *     so a file existing does not prove this root was written to it.
 *   - A partition that cannot be read counts as missing. It is moved aside, never
 *     overwritten, before its replacement is written.
 *
 * Retry:
 *   - Transient gRPC errors (UNAVAILABLE / DEADLINE_EXCEEDED / RESOURCE_EXHAUSTED)
 *     are retried per chunk with linear backoff.
 *   - `Invalid session ID` / UNAUTHENTICATED fails loud immediately (single
 *     account session shared with the running terminal — never retry-storm).
 *
 * All params are required (fail-loud, no silent defaults) except --chunk-days
 * (default 7), --logfile (default ./oi-backfill-<ts>.log) and --no-resume
 * (default off; refetches every chunk and merges it into what is on disk).
 *
 * Usage:
 *   THETADATA_CREDENTIALS_FILE=/path/to/creds.txt \
 *   node tools/oi-backfill.mjs \
 *     --roots "SPXW SPX" \
 *     --start 2022-01-03 \
 *     --end 2026-03-31 \
 *     --store-root /path/to/data-root \
 *     [--chunk-days 7] [--logfile /path/to/oi-backfill.log] [--no-resume]
 */

import { fileURLToPath, pathToFileURL } from "url";
import { dirname, resolve, join } from "path";
import { existsSync, mkdirSync, createWriteStream, renameSync } from "fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(__dirname, "../packages/mcp-server/dist/test-exports.js");

const TRANSIENT_RE = /UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|ECONNRESET|socket hang up/i;
const SESSION_RE = /Invalid session ID|UNAUTHENTICATED/i;
const NOT_FOUND_RE = /NOT_FOUND|No data found/i;
const MAX_CHUNK_ATTEMPTS = 5;
const RETRY_BASE_MS = 2000;
// Flags that may be given bare. An explicit value must be true or false.
const BOOLEAN_FLAGS = new Set(["no-resume"]);

function die(message) {
  console.error(`ERROR ${message}`);
  process.exit(1);
}

function requireBoolean(value, name) {
  if (value !== "true" && value !== "false")
    die(`--${name} must be true or false (got "${value}")`);
  return value === "true";
}

export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) die(`Unexpected positional argument: ${arg}`);
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      const name = arg.slice(2, eq);
      const text = arg.slice(eq + 1);
      args[name] = BOOLEAN_FLAGS.has(name) ? requireBoolean(text, name) : text;
      continue;
    }
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (BOOLEAN_FLAGS.has(key)) {
      const bare = value === undefined || value.startsWith("--");
      args[key] = bare ? true : requireBoolean(value, key);
      if (!bare) i += 1;
      continue;
    }
    if (value === undefined || value.startsWith("--")) die(`Missing value for --${key}`);
    args[key] = value;
    i += 1;
  }
  return args;
}

function requireDate(value, name) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) die(`--${name} is required and must use YYYY-MM-DD`);
  const date = new Date(`${text}T12:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    die(`--${name} must be a valid calendar date`);
  }
  return text;
}

export function parseRoots(value) {
  const roots = String(value ?? "")
    .split(/[\s,]+/)
    .map((r) => r.trim().toUpperCase())
    .filter(Boolean);
  return [...new Set(roots)];
}

function requireRoots(value) {
  if (!value) die('--roots is required (e.g. --roots "SPXW SPX")');
  const roots = parseRoots(value);
  if (roots.length === 0) die("--roots must include at least one root");
  return roots;
}

function requirePositiveInt(value, name, fallback) {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    die(`--${name} is required`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) die(`--${name} must be a positive integer`);
  return parsed;
}

// Wire root -> canonical underlying for partitioning. SPXW (weeklies/dailies)
// and SPX (monthlies) both partition under underlying=SPX, mirroring the quote
// store. Other roots partition under themselves.
export function underlyingForRoot(root) {
  if (root === "SPX" || root === "SPXW") return "SPX";
  return root;
}

// The roots whose contracts a partition holds. An OCC ticker is the root followed
// by a fixed 15-character tail (yymmdd, C or P, 8-digit strike). Throws when the
// file cannot be read.
export async function readPartitionRoots(conn, file) {
  const reader = await conn.runAndReadAll(
    `SELECT DISTINCT regexp_extract(ticker, '^(?:O:)?(.+)[0-9]{6}[CP][0-9]{8}$', 1)
       FROM read_parquet($1, hive_partitioning=false)`,
    [file],
  );
  return new Set(reader.getRows().map((row) => String(row[0])));
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function buildChunks(start, end, chunkDays) {
  const chunks = [];
  let cursor = start;
  while (cursor <= end) {
    let chunkEnd = addDaysIso(cursor, chunkDays - 1);
    if (chunkEnd > end) chunkEnd = end;
    chunks.push({ from: cursor, to: chunkEnd });
    cursor = addDaysIso(chunkEnd, 1);
  }
  return chunks;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeLogger(logfile) {
  mkdirSync(dirname(logfile), { recursive: true });
  const stream = createWriteStream(logfile, { flags: "a" });
  return {
    log(line) {
      const stamped = `${new Date().toISOString()} ${line}`;
      console.log(stamped);
      stream.write(`${stamped}\n`);
    },
    close() {
      return new Promise((r) => stream.end(r));
    },
  };
}

// `market` stands in for the built MCP module so tests can run without a provider.
export async function main(argv = process.argv.slice(2), market = null) {
  const args = parseArgs(argv);
  const roots = requireRoots(args.roots);
  const start = requireDate(args.start, "start");
  const end = requireDate(args.end, "end");
  if (start > end) die("--start must be on or before --end");
  const chunkDays = requirePositiveInt(args["chunk-days"], "chunk-days", 7);
  const storeRoot = args["store-root"];
  if (!storeRoot) die("--store-root is required (e.g. --store-root /path/to/data-root)");
  // --no-resume refetches chunks this root already covers. The per-date write below
  // merges by occ_ticker, so re-fetching is idempotent.
  const noResume = args["no-resume"] === true;

  if (!process.env.THETADATA_CREDENTIALS_FILE) {
    die("THETADATA_CREDENTIALS_FILE env var is required (path to ThetaData creds file)");
  }
  process.env.THETADATA_MDDS_HOST = process.env.THETADATA_MDDS_HOST || "mdds-01.thetadata.us";
  process.env.THETADATA_MDDS_PORT = process.env.THETADATA_MDDS_PORT || "443";
  process.env.THETADATA_MDDS_CLIENT_TYPE = process.env.THETADATA_MDDS_CLIENT_TYPE || "terminal";

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const logfile = args.logfile
    ? resolve(args.logfile)
    : resolve(process.cwd(), `oi-backfill-${ts}.log`);
  const logger = makeLogger(logfile);

  logger.log(
    `START roots=${roots.join(",")} window=${start}..${end} chunkDays=${chunkDays} storeRoot=${storeRoot} logfile=${logfile}`,
  );

  const mod = market ?? (await import(DIST));
  const {
    ThetaMddsClient,
    optionHistoryOpenInterest,
    ParquetOiDailyStore,
    resolveMarketDir,
    TickerRegistry,
  } = mod;
  const { DuckDBInstance } = await import("@duckdb/node-api");

  const marketDir = resolveMarketDir(storeRoot);

  function partitionFile(underlying, date) {
    return join(
      marketDir,
      "option_oi_daily",
      `underlying=${underlying}`,
      `date=${date}`,
      "data.parquet",
    );
  }

  // One :memory: DuckDB instance with external access for COPY ... TO parquet.
  const instance = await DuckDBInstance.create(":memory:", { enable_external_access: "true" });
  const conn = await instance.connect();
  const ctx = {
    conn,
    dataDir: storeRoot,
    parquetMode: true,
    tickers: new TickerRegistry([]),
  };
  const store = new ParquetOiDailyStore(ctx);

  async function rootPresent(root, underlying, date) {
    const file = partitionFile(underlying, date);
    if (!existsSync(file)) return false;
    try {
      return (await readPartitionRoots(conn, file)).has(root);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.log(`[${root}] ${date} UNREADABLE partition, treating as missing: ${msg}`);
      return false;
    }
  }

  const client = new ThetaMddsClient();
  await client.connect();
  logger.log(
    `CONNECT authenticated session acquired target=${process.env.THETADATA_MDDS_HOST}:${process.env.THETADATA_MDDS_PORT}`,
  );

  const startedAt = Date.now();
  const perRoot = new Map(
    roots.map((r) => [r, { rows: 0, written: 0, skippedChunks: 0, failedChunks: 0 }]),
  );
  let cumulativeRows = 0;
  const failedChunkList = [];

  try {
    for (const root of roots) {
      const underlying = underlyingForRoot(root);
      const chunks = buildChunks(start, end, chunkDays);
      const rootStats = perRoot.get(root);

      for (const chunk of chunks) {
        // Resume: skip the fetch only when every weekday partition already holds
        // this root. A market holiday has no partition, so its chunk is refetched;
        // the write below is idempotent.
        const calendarDates = [];
        for (let d = chunk.from; d <= chunk.to; d = addDaysIso(d, 1)) calendarDates.push(d);
        const weekdays = calendarDates.filter((d) => {
          const dow = new Date(`${d}T12:00:00.000Z`).getUTCDay();
          return dow !== 0 && dow !== 6;
        });
        if (!noResume) {
          let missing = 0;
          for (const d of weekdays) {
            if (!(await rootPresent(root, underlying, d))) missing += 1;
          }
          if (weekdays.length > 0 && missing === 0) {
            rootStats.skippedChunks += 1;
            logger.log(`[${root}] ${chunk.from}..${chunk.to} SKIP (${root} in every weekday file)`);
            continue;
          }
        }

        const chunkStart = Date.now();
        let oiRows = null;
        let lastError = null;
        for (let attempt = 1; attempt <= MAX_CHUNK_ATTEMPTS; attempt += 1) {
          try {
            oiRows = await optionHistoryOpenInterest(client, {
              symbol: root,
              expiration: "*",
              startDate: chunk.from,
              endDate: chunk.to,
            });
            break;
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (SESSION_RE.test(msg)) {
              logger.log(`[${root}] ${chunk.from}..${chunk.to} ERROR session-collision: ${msg}`);
              await logger.close();
              client.close();
              console.error(
                "ERROR Invalid session ID / UNAUTHENTICATED — single account session collided with the running terminal. STOPPING (no retry).",
              );
              process.exit(2);
            }
            if (NOT_FOUND_RE.test(msg)) {
              oiRows = [];
              break;
            }
            lastError = error;
            if (!TRANSIENT_RE.test(msg) || attempt === MAX_CHUNK_ATTEMPTS) break;
            logger.log(
              `[${root}] ${chunk.from}..${chunk.to} RETRY attempt=${attempt} transient: ${msg}`,
            );
            await sleep(RETRY_BASE_MS * attempt);
          }
        }

        if (oiRows === null) {
          const msg = lastError instanceof Error ? lastError.message : String(lastError);
          rootStats.failedChunks += 1;
          failedChunkList.push({ root, from: chunk.from, to: chunk.to, error: msg });
          logger.log(
            `[${root}] ${chunk.from}..${chunk.to} ERROR fetch failed after ${MAX_CHUNK_ATTEMPTS} attempts: ${msg}`,
          );
          continue;
        }

        // Group rows by (underlying, date). All rows for SPX/SPXW resolve to the
        // SPX underlying partition; date comes from the normalized OI report date.
        const byDate = new Map();
        for (const r of oiRows) {
          let bucket = byDate.get(r.date);
          if (!bucket) {
            bucket = [];
            byDate.set(r.date, bucket);
          }
          bucket.push({
            occ_ticker: r.ticker,
            underlying,
            date: r.date,
            expiration: r.expiration,
            strike: r.strike,
            right: r.right,
            open_interest: r.openInterest,
            source: "thetadata",
          });
        }

        // Checkpoint: write each date partition. Roots that share an underlying
        // (SPX + SPXW) must not clobber each other, so rows already on disk are
        // read back and merged, whatever order the roots run in.
        let written = 0;
        for (const [date, rows] of byDate) {
          const file = partitionFile(underlying, date);
          if (existsSync(file)) {
            // Merge with existing partition (other root or prior run) and
            // de-dup on occ_ticker so re-runs are idempotent.
            let existing = [];
            try {
              existing = await store.readOiDaily(underlying, date, date);
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              const aside = `${file}.unreadable-${Date.now()}`;
              renameSync(file, aside);
              logger.log(`[${root}] ${date} UNREADABLE partition moved to ${aside}: ${msg}`);
            }
            const merged = new Map();
            for (const er of existing) merged.set(er.occ_ticker, er);
            for (const nr of rows) merged.set(nr.occ_ticker, nr);
            await store.writeOiDaily(underlying, date, [...merged.values()]);
          } else {
            await store.writeOiDaily(underlying, date, rows);
          }
          written += rows.length;
        }

        const wall = ((Date.now() - chunkStart) / 1000).toFixed(1);
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        rootStats.rows += oiRows.length;
        rootStats.written += written;
        cumulativeRows += oiRows.length;
        logger.log(
          `[${root}] ${chunk.from}..${chunk.to} rows=${oiRows.length} wall=${wall}s cumulative=${cumulativeRows}/${elapsed}s`,
        );
      }

      logger.log(
        `DONE ${root} rows=${rootStats.rows} written=${rootStats.written} skippedChunks=${rootStats.skippedChunks} failedChunks=${rootStats.failedChunks}`,
      );
    }
  } finally {
    client.close();
    try {
      conn.closeSync();
    } catch {
      /* non-fatal */
    }
    try {
      instance.closeSync();
    } catch {
      /* non-fatal */
    }
  }

  const totalWall = ((Date.now() - startedAt) / 1000).toFixed(1);
  logger.log("SUMMARY ----------------------------------------");
  for (const [root, s] of perRoot) {
    logger.log(
      `SUMMARY [${root}] rows=${s.rows} written=${s.written} skippedChunks=${s.skippedChunks} failedChunks=${s.failedChunks}`,
    );
  }
  logger.log(
    `SUMMARY totalRows=${cumulativeRows} wall=${totalWall}s failedChunks=${failedChunkList.length}`,
  );
  for (const f of failedChunkList) {
    logger.log(`SUMMARY FAILED-CHUNK [${f.root}] ${f.from}..${f.to} ${f.error}`);
  }
  logger.log(
    failedChunkList.length === 0
      ? "DONE ALL"
      : `DONE WITH FAILURES (${failedChunkList.length} chunks)`,
  );
  await logger.close();
  process.exitCode = failedChunkList.length === 0 ? 0 : 1;
}

const invokedAsScript = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedAsScript) {
  main().catch((error) => {
    console.error("ERROR", error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}
