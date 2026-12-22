#!/usr/bin/env node
// tools/enrichment-check.mjs
//
// Answers "do the stored daily indicators still follow from the stored prices?"
// It rebuilds market/enriched from market/spot in a scratch folder, with the same
// code the refresh uses, and compares every value. By default it only reads the
// data root.
//
//   node tools/enrichment-check.mjs [--json]                  check, and the dry run
//   node tools/enrichment-check.mjs --repair --backup <dir>   replace what differs
//   node tools/enrichment-check.mjs --restore <dir>           undo a repair
//
// Options:
//   --tickers A,B               default: TRADEBLOCKS_SPOT_TICKERS
//   --known-split AMZN:<date>   prices before <date> are not split-adjusted. The
//                               sessions that read across it are reported as known,
//                               never repaired, and do not fail the check. Repeatable.
//   --scratch <dir>             where to rebuild (default: the system temp folder)
//
// Exit codes: 0 every value matches, 1 stale values found, 2 the check could not run.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ConfigError, assertFreshDist, parseList } from "./refresh-market-data.mjs";

const DIST = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../packages/mcp-server/dist/test-exports.js",
);
const CONTEXT = "context";
const CONTEXT_INPUTS = ["SPX", "VIX", "VIX9D", "VIX3M"];

export function parseCheckArgs(argv, env = process.env) {
  const args = { json: false, repair: false, backup: null, restore: null, knownSplits: {} };
  let tickers = env.TRADEBLOCKS_SPOT_TICKERS;
  let source = "TRADEBLOCKS_SPOT_TICKERS";
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const next = argv[(i += 1)];
      if (!next || next.startsWith("--")) throw new ConfigError(`${flag} needs a value`);
      return next;
    };
    if (flag === "--json") args.json = true;
    else if (flag === "--repair") args.repair = true;
    else if (flag === "--backup") args.backup = resolve(value());
    else if (flag === "--restore") args.restore = resolve(value());
    else if (flag === "--scratch") args.scratch = resolve(value());
    else if (flag === "--tickers") {
      tickers = value();
      source = flag;
    } else if (flag === "--known-split") {
      const [, ticker, date] = /^([A-Z0-9]+):(\d{4}-\d{2}-\d{2})$/.exec(value()) ?? [];
      if (!ticker) throw new ConfigError("--known-split needs TICKER:YYYY-MM-DD");
      (args.knownSplits[ticker] ??= []).push(date);
    } else throw new ConfigError(`unknown option ${flag}`);
  }
  if (args.repair !== Boolean(args.backup))
    throw new ConfigError("--repair and --backup <dir> go together");
  if (args.repair && args.restore) throw new ConfigError("choose --repair or --restore");
  args.tickers = parseList(tickers, source);
  if (!args.restore && args.tickers.length === 0) throw new ConfigError(`${source} is empty`);
  return args;
}

/** The enricher's own tolerance, scaled so large values are held to the same precision. */
export function sameValue(stored, rebuilt, type, epsilon) {
  const absent = (value) => value === null || value === undefined;
  if (absent(stored) || absent(rebuilt)) return absent(stored) && absent(rebuilt);
  if (type === "varchar") return String(stored) === String(rebuilt);
  const [a, b] = [Number(stored), Number(rebuilt)];
  if (type === "integer") return a === b;
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) && Number.isNaN(b);
  return Math.abs(a - b) <= epsilon * Math.max(1, Math.abs(b));
}

/**
 * Compare one group (a ticker, or the context) session by session.
 * `stored` and `rebuilt` map a session date to its row; a date on one side only
 * is stale in every field.
 */
export function compareGroup({ stored, rebuilt, fieldTypes, epsilon, isKnown = () => false }) {
  const empty = () => ({ values: 0, sessions: [], columns: {} });
  const result = { compared: 0, stale: empty(), known: empty() };
  for (const date of [...new Set([...stored.keys(), ...rebuilt.keys()])].sort()) {
    const [a, b] = [stored.get(date), rebuilt.get(date)];
    const bucket = isKnown(date) ? result.known : result.stale;
    let differs = !a || !b;
    for (const [field, type] of Object.entries(fieldTypes)) {
      if (!(field in (b ?? a))) continue;
      result.compared += 1;
      if (a && b && sameValue(a[field], b[field], type, epsilon)) continue;
      differs = true;
      bucket.values += 1;
      bucket.columns[field] = (bucket.columns[field] ?? 0) + 1;
    }
    if (differs) bucket.sessions.push(date);
  }
  return result;
}

const groupDir = (market, group) =>
  join(market, "enriched", group === CONTEXT ? CONTEXT : `ticker=${group}`);
const partition = (market, group, date) =>
  join(groupDir(market, group), `date=${date}`, "data.parquet");
const sha256 = async (file) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");

/** Trading sessions with a file. Files on market holidays are not sessions and are skipped. */
function sessionFiles(mod, dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith("date=") && existsSync(join(dir, name, "data.parquet")))
    .map((name) => name.slice("date=".length))
    .filter((date) => mod.isXnysSessionDate(date))
    .sort();
}

async function readGroup(mod, conn, market, group) {
  const dates = sessionFiles(mod, groupDir(market, group));
  if (dates.length === 0) return new Map();
  const files = dates.map((date) => `'${partition(market, group, date).replaceAll("'", "''")}'`);
  const reader = await conn.runAndReadAll(
    `SELECT * REPLACE (CAST(date AS VARCHAR) AS date)
       FROM read_parquet([${files.join(",")}], hive_partitioning=false, union_by_name=true)`,
  );
  return new Map(reader.getRowObjects().map((row) => [row.date, row]));
}

/** Size and time of every price and indicator file the result rests on. */
function fingerprint(mod, market, tickers, groups) {
  const out = new Map();
  const dirs = [
    ...tickers.map((ticker) => join(market, "spot", `ticker=${ticker}`)),
    ...groups.map((group) => groupDir(market, group)),
  ];
  for (const dir of dirs) {
    for (const date of sessionFiles(mod, dir)) {
      const file = join(dir, `date=${date}`, "data.parquet");
      const { size, mtimeMs } = statSync(file);
      out.set(file, `${size}:${mtimeMs}`);
    }
  }
  return out;
}

const sameFiles = (a, b) =>
  a.size === b.size && [...a].every(([file, stamp]) => b.get(file) === stamp);

async function compareAll(ctx) {
  const { mod, conn, market, scratchMarket, groups, args } = ctx;
  const report = {
    schemaVersion: 1,
    status: "match",
    generatedAt: new Date().toISOString(),
    lookbackDays: mod.ENRICHMENT_LOOKBACK_CALENDAR_DAYS,
    comparedValues: 0,
    staleValues: 0,
    staleSessions: 0,
    groups: {},
    known: {},
  };
  const stale = [];
  for (const group of groups) {
    const splits = args.knownSplits[group] ?? [];
    const result = compareGroup({
      stored: await readGroup(mod, conn, market, group),
      rebuilt: await readGroup(mod, conn, scratchMarket, group),
      fieldTypes: group === CONTEXT ? mod.CONTEXT_FIELD_TYPES : mod.ENRICHED_FIELD_TYPES,
      epsilon: mod.DOUBLE_EPSILON,
      isKnown: (date) => splits.some((from) => date >= from && date <= mod.lastDependentDate(from)),
    });
    report.comparedValues += result.compared;
    for (const [name, bucket] of [
      ["groups", result.stale],
      ["known", result.known],
    ]) {
      if (bucket.sessions.length === 0) continue;
      report[name][group] = {
        values: bucket.values,
        sessions: bucket.sessions.length,
        first: bucket.sessions[0],
        last: bucket.sessions.at(-1),
        columns: bucket.columns,
      };
    }
    report.staleValues += result.stale.values;
    report.staleSessions += result.stale.sessions.length;
    stale.push(...result.stale.sessions.map((date) => ({ group, date })));
  }
  if (stale.length > 0) report.status = "stale";
  return { report, stale };
}

const recordKey = ({ dataset, partition: { ticker = "", date } }) => `${dataset}/${ticker}/${date}`;

/** Partitions that already have a provenance record. */
async function recordedPartitions(market) {
  const dir = join(market, ".provenance", "heads");
  if (!existsSync(dir)) return new Set();
  const names = readdirSync(dir, { recursive: true }).filter((name) => name.endsWith(".json"));
  const heads = await Promise.all(names.map((name) => readFile(join(dir, name), "utf8")));
  return new Set(heads.map((text) => recordKey(JSON.parse(text))));
}

/**
 * Put one file in place through the store's own atomic writer. A partition that
 * has a provenance record gets a new one, so the record still describes the file.
 */
async function install({ mod, conn, dataDir, market, recorded }, { group, date }, sourceFile) {
  const identity =
    group === CONTEXT
      ? { dataset: "enriched_context", partition: { date } }
      : { dataset: "enriched", partition: { ticker: group, date } };
  const selectQuery = `SELECT * FROM read_parquet('${sourceFile.replaceAll("'", "''")}', hive_partitioning=false)`;
  const quality = { kind: "writer-input-complete" };
  const write = () =>
    group === CONTEXT
      ? mod.writeEnrichedContextPartition(conn, { dataDir, date, selectQuery, quality })
      : mod.writeEnrichedTickerPartition(conn, {
          dataDir,
          ticker: group,
          date,
          selectQuery,
          quality,
        });
  if (!recorded.has(recordKey(identity))) {
    await write();
    return;
  }
  await mod.runPartitionCommitAttempt(
    {
      attemptId: `enrichment-check-${group}-${date}-${Date.now()}`,
      recorder: new mod.FilePartitionCommitStore(market),
    },
    write,
  );
}

async function repair(ctx, stale, before) {
  const { mod, market, scratchMarket, args, tickers, groups, stamps, log } = ctx;
  if (existsSync(args.backup)) throw new ConfigError(`backup folder exists: ${args.backup}`);
  if (!relative(ctx.root, args.backup).startsWith(".."))
    throw new ConfigError("the backup folder must be outside the data root");
  const entries = [];
  await mkdir(args.backup, { recursive: true });
  for (const { group, date } of stale) {
    if (!existsSync(partition(scratchMarket, group, date))) {
      throw new Error(`${group} ${date} has indicators but no usable prices; nothing was replaced`);
    }
    const live = partition(market, group, date);
    const entry = { group, date, sha256: null };
    if (existsSync(live)) {
      const saved = partition(args.backup, group, date);
      await mkdir(dirname(saved), { recursive: true });
      await copyFile(live, saved);
      entry.sha256 = await sha256(saved);
      if (entry.sha256 !== (await sha256(live))) throw new Error(`backup differs: ${live}`);
    }
    entries.push(entry);
  }
  await writeFile(join(args.backup, "files.json"), JSON.stringify(entries));
  await writeFile(join(args.backup, "before.json"), JSON.stringify(before, null, 2));
  if (!sameFiles(stamps, fingerprint(mod, market, tickers, groups)))
    throw new Error("prices or indicators changed while this ran; nothing was replaced");
  log(`backed up ${entries.length} file(s) to ${args.backup}; replacing them`);
  for (const target of stale) {
    await install(ctx, target, partition(scratchMarket, target.group, target.date));
  }
  const { report } = await compareAll(ctx);
  await writeFile(join(args.backup, "after.json"), JSON.stringify(report, null, 2));
  return report;
}

async function restore(ctx) {
  const { args, market, log } = ctx;
  const entries = JSON.parse(await readFile(join(args.restore, "files.json"), "utf8"));
  // Read every saved file before the first write, so a damaged backup changes nothing.
  for (const { group, date, sha256: expected } of entries) {
    if (expected && expected !== (await sha256(partition(args.restore, group, date))))
      throw new Error(`backup file is damaged: ${group} ${date}`);
  }
  let restored = 0;
  for (const entry of entries) {
    if (!entry.sha256) {
      log(`left in place, it did not exist before: ${partition(market, entry.group, entry.date)}`);
      continue;
    }
    await install(ctx, entry, partition(args.restore, entry.group, entry.date));
    restored += 1;
  }
  return { status: "restored", files: restored };
}

export async function runEnrichmentCheck(args, { env = process.env, log = () => {} } = {}) {
  await assertFreshDist();
  const mod = await import(pathToFileURL(DIST).href);
  const root = resolve(env.TRADEBLOCKS_DATA_ROOT || join(env.HOME, "tradeblocks-data"));
  const market = join(root, "market");
  if (!existsSync(join(market, "spot"))) throw new Error(`no price files under ${market}`);
  const scratch = await mkdtemp(join(args.scratch ?? tmpdir(), "enrichment-check-"));
  let marketConn;
  try {
    // Prices are linked read-only in effect: enrichment writes only market/enriched
    // and market-meta, and both of those belong to the scratch folder.
    const scratchMarket = join(scratch, "market");
    await mkdir(join(scratch, "database"), { recursive: true });
    await mkdir(scratchMarket);
    await symlink(join(market, "spot"), join(scratchMarket, "spot"));
    mod.setDataRoot(scratch);
    marketConn = await mod.openMarketParquetConnection(join(scratch, "database"));
    const { conn } = marketConn;
    const { tickers } = args;
    const groups = CONTEXT_INPUTS.every((ticker) => tickers.includes(ticker))
      ? [...tickers, CONTEXT]
      : tickers;
    const ctx = { mod, conn, args, root, market, scratchMarket, tickers, groups, log };
    // The partition writers resolve this folder themselves.
    ctx.dataDir = root;
    if (args.repair || args.restore) ctx.recorded = await recordedPartitions(market);
    if (args.restore) {
      mod.setDataRoot(root);
      return await restore(ctx);
    }
    ctx.stamps = fingerprint(mod, market, tickers, groups);
    const dataDir = join(scratch, "database");
    const stores = mod.createMarketStores({
      conn,
      dataDir,
      parquetMode: true,
      tickers: await mod.loadRegistry({ dataDir }),
    });
    for (const ticker of tickers) {
      if (sessionFiles(mod, join(market, "spot", `ticker=${ticker}`)).length === 0)
        throw new Error(`no price files for ${ticker}`);
      await stores.enriched.compute(ticker, "", "");
      log(`rebuilt ${ticker}`);
    }
    if (groups.includes(CONTEXT)) await stores.enriched.computeContext("", "");
    const { report, stale } = await compareAll(ctx);
    if (!args.repair || stale.length === 0) return report;
    mod.setDataRoot(root);
    return await repair(ctx, stale, report);
  } finally {
    if (marketConn) await marketConn.close();
    mod.resetDataRoot();
    await rm(scratch, { recursive: true, force: true });
  }
}

export function describe(report) {
  if (report.status === "restored") return `restored ${report.files} file(s)`;
  const line = ([group, r]) =>
    `  ${group}: ${r.values} value(s) on ${r.sessions} session(s), ${r.first} to ${r.last}`;
  return [
    `${report.staleValues} stale value(s) in ${report.staleSessions} file(s); ` +
      `${report.comparedValues} compared, ${report.lookbackDays} days of history`,
    ...Object.entries(report.groups).map(line),
    ...(Object.keys(report.known).length > 0 ? ["known, not repaired (unadjusted split):"] : []),
    ...Object.entries(report.known).map(line),
  ].join("\n");
}

async function main() {
  let args = { json: process.argv.includes("--json") };
  let report;
  try {
    args = parseCheckArgs(process.argv.slice(2));
    report = await runEnrichmentCheck(args, {
      log: (line) => console.error(`[enrichment] ${line}`),
    });
  } catch (error) {
    report = { schemaVersion: 1, status: "unknown", reason: error.message };
    console.error(`[enrichment] could not finish: ${error.message}`);
  }
  if (args.json) console.log(JSON.stringify(report));
  else if (report.status !== "unknown") console.log(describe(report));
  process.exit({ match: 0, restored: 0, stale: 1 }[report.status] ?? 2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
