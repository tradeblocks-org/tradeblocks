// Two real processes writing the same partition files at the same time (made-up data).
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// The Frontend job has no built MCP package, so this shows as skipped there. The MCP
// Server job builds it first and runs it. Locally, build first: an old build tests old code.
const DIST = resolve(here, "../../packages/mcp-server/dist/test-exports.js");
const DIST_URL = pathToFileURL(DIST).href;
const DATE = "2025-01-07";
const CONTRACT = "SPXW250107C05000000";
const WRITES = 15;

jest.setTimeout(180_000);

// Opens its own DuckDB, says READY, waits for the start signal, then writes one minute
// per call: minute n of 2 writers x WRITES minutes, so every write meets the other's.
const WRITER = `
const [distUrl, dataRoot, first, count] = process.argv.slice(1);
const mod = await import(distUrl);
mod.setDataRoot(dataRoot);
const dataDir = dataRoot + "/database";
const market = await mod.openMarketParquetConnection(dataDir);
const stores = mod.createMarketStores({
  conn: market.conn,
  dataDir,
  parquetMode: true,
  tickers: await mod.loadRegistry({ dataDir }),
});
const minute = (n) =>
  String(Math.floor((570 + n) / 60)).padStart(2, "0") + ":" + String((570 + n) % 60).padStart(2, "0");
process.stdout.write("READY\\n");
await new Promise((go) => process.stdin.once("data", go));
for (let n = Number(first); n < Number(first) + 2 * Number(count); n += 2) {
  await stores.spot.writeBars(
    "SPX",
    "${DATE}",
    [{ ticker: "SPX", date: "${DATE}", time: minute(n), open: 1, high: 2, low: 1, close: 2, volume: 0 }],
    { barMinutes: 1 },
  );
  await stores.quote.writeQuotes("SPX", "${DATE}", [
    { occ_ticker: "${CONTRACT}", timestamp: "${DATE} " + minute(n), bid: 1, ask: 2 },
  ]);
}
await market.close();
process.exit(0);
`;

function startWriter(dataRoot, first) {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", WRITER, DIST_URL, dataRoot, String(first), String(WRITES)],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TRADEBLOCKS_PARQUET: "true" } },
  );
  let stdout = "";
  let stderr = "";
  let ready;
  const isReady = new Promise((done) => (ready = done));
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("READY")) ready();
  });
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const finished = new Promise((done, fail) => {
    child.on("error", fail);
    child.on("exit", (code) => {
      ready();
      done({ code, stderr });
    });
  });
  return { child, isReady, finished };
}

(existsSync(DIST) ? describe : describe.skip)("two processes, one partition", () => {
  let root;
  let writers;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "two-writers-"));
    mkdirSync(join(root, "database"));
    mkdirSync(join(root, "market"));
    writers = [];
  });
  afterEach(() => {
    for (const { child } of writers) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });

  it("loses no minute and leaves no lock in the market folder", async () => {
    const mod = await import(DIST_URL);
    mod.setDataRoot(root);
    const dataDir = join(root, "database");
    const market = await mod.openMarketParquetConnection(dataDir);
    try {
      const stores = mod.createMarketStores({
        conn: market.conn,
        dataDir,
        parquetMode: true,
        tickers: await mod.loadRegistry({ dataDir }),
      });
      // Two stored minutes tell the store that the day holds 1-minute bars.
      await stores.spot.writeBars(
        "SPX",
        DATE,
        ["09:30", "09:31"].map((time) => ({
          ticker: "SPX",
          date: DATE,
          time,
          open: 1,
          high: 2,
          low: 1,
          close: 2,
          volume: 0,
        })),
      );
      writers = [startWriter(root, 2), startWriter(root, 3)];
      await Promise.all(writers.map((writer) => writer.isReady));
      for (const { child } of writers) child.stdin.write("go\n");
      const results = await Promise.all(writers.map((writer) => writer.finished));
      expect(results.map(({ code, stderr }) => (code === 0 ? "ok" : stderr))).toEqual(["ok", "ok"]);

      expect(await stores.spot.readBars("SPX", DATE, DATE)).toHaveLength(2 + 2 * WRITES);
      const quotes = await stores.quote.readQuotes([CONTRACT], DATE, DATE);
      expect(quotes.get(CONTRACT)).toHaveLength(2 * WRITES);
      expect(readdirSync(join(root, "market")).sort()).toEqual(["option_quote_minutes", "spot"]);
      expect(existsSync(join(root, "market.locks"))).toBe(true);
    } finally {
      await market.close();
      mod.resetDataRoot();
    }
  });
});
