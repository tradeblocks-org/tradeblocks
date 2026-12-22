import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const load = (path) => import(pathToFileURL(resolve(here, path)).href);
const { compareGroup, parseCheckArgs, runEnrichmentCheck, sameValue } =
  await load("../enrichment-check.mjs");
// The Frontend job has no built MCP package, so the real-file cases show as skipped
// there. The MCP Server job builds it first and runs them.
const DIST = "../../packages/mcp-server/dist/test-exports.js";
const mod = existsSync(resolve(here, DIST)) ? await load(DIST) : null;

const TICKERS = ["SPX", "VIX", "VIX9D", "VIX3M", "QQQ"];
const DATES = [];
for (let day = Date.UTC(2026, 0, 2); mod && DATES.length < 40; day += 86_400_000) {
  const date = new Date(day).toISOString().slice(0, 10);
  if (mod.isXnysSessionDate(date)) DATES.push(date);
}
const CHANGED = DATES[25];
const HOLIDAY = "2026-01-19";

// Real Parquet files, one per session: slow on a busy machine.
jest.setTimeout(180_000);

describe("enrichment check arguments", () => {
  const env = { TRADEBLOCKS_SPOT_TICKERS: "SPX,QQQ" };
  it("reads tickers from the environment and repeats known splits", () => {
    const args = parseCheckArgs(
      ["--known-split", "AMZN:2022-06-06", "--known-split", "AMZN:2030-01-02"],
      env,
    );
    expect(args.tickers).toEqual(["SPX", "QQQ"]);
    expect(args.knownSplits).toEqual({ AMZN: ["2022-06-06", "2030-01-02"] });
    expect(args.repair).toBe(false);
  });
  it.each([
    [["--repair"], /go together/],
    [["--backup", "x"], /go together/],
    [["--known-split", "AMZN"], /TICKER/],
    [["--fix"], /unknown option/],
    [["--tickers"], /needs a value/],
  ])("refuses %j", (argv, message) => {
    expect(() => parseCheckArgs(argv, env)).toThrow(message);
  });
});

describe("comparison", () => {
  it("scales the tolerance and never treats a blank as a match", () => {
    expect(sameValue(7000, 7000 + 1e-6, "double", 1e-9)).toBe(true);
    expect(sameValue(7000, 7000.01, "double", 1e-9)).toBe(false);
    expect(sameValue(0, 1e-8, "double", 1e-9)).toBe(false);
    expect(sameValue(null, 0, "double", 1e-9)).toBe(false);
    expect(sameValue(null, undefined, "double", 1e-9)).toBe(true);
    expect(sameValue(1, 2, "integer", 1e-9)).toBe(false);
  });
  it("counts a session present on one side only", () => {
    const result = compareGroup({
      stored: new Map([["2026-01-02", { a: 1 }]]),
      rebuilt: new Map([["2026-01-05", { a: 1 }]]),
      fieldTypes: { a: "double" },
      epsilon: 1e-9,
    });
    expect(result.stale.sessions).toEqual(["2026-01-02", "2026-01-05"]);
  });
});

(mod ? describe : describe.skip)("check, repair and restore on real files", () => {
  let seed;
  let root;
  let env;
  const file = (...parts) => join(root, "data", "market", ...parts, "data.parquet");
  const check = (...argv) =>
    runEnrichmentCheck(parseCheckArgs(["--scratch", root, ...argv], env), { env });

  // Writes to the data root the way the refresh does.
  async function withStores(work) {
    const data = join(root, "data");
    const dataDir = join(data, "database");
    mod.setDataRoot(data);
    const market = await mod.openMarketParquetConnection(dataDir);
    try {
      const tickers = await mod.loadRegistry({ dataDir });
      await work(
        mod.createMarketStores({ conn: market.conn, dataDir, parquetMode: true, tickers }),
        market.conn,
      );
    } finally {
      await market.close();
      mod.resetDataRoot();
    }
  }
  const writeDay = (stores, ticker, date, close) =>
    stores.spot.writeBars(
      ticker,
      date,
      ["09:30", "15:59"].map((time, i) => ({
        ticker,
        date,
        time,
        open: close - 1 + i,
        high: close + 3,
        low: close - 4,
        close: close + i - 1,
        volume: 0,
      })),
    );

  beforeAll(async () => {
    seed = root = mkdtempSync(join(tmpdir(), "enrichment-check-seed-"));
    mkdirSync(join(root, "data", "database"), { recursive: true });
    mkdirSync(join(root, "data", "market"), { recursive: true });
    await withStores(async (stores) => {
      for (const [n, ticker] of TICKERS.entries()) {
        for (const [i, date] of DATES.entries()) {
          await writeDay(stores, ticker, date, 100 * (n + 1) + Math.sin(i) * 5);
        }
        await stores.enriched.compute(ticker, "", "");
      }
      await stores.enriched.computeContext("", "");
    });
  });
  afterAll(() => rmSync(seed, { recursive: true, force: true }));
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "enrichment-check-test-"));
    cpSync(seed, root, { recursive: true });
    env = { TRADEBLOCKS_DATA_ROOT: join(root, "data"), TRADEBLOCKS_SPOT_TICKERS: TICKERS.join() };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("finds a changed price, repairs it, and can undo the repair", async () => {
    // A leftover file on a market holiday is not a session: ignored, and never removed.
    const holiday = file("enriched", "ticker=VIX", `date=${HOLIDAY}`);
    mkdirSync(dirname(holiday), { recursive: true });
    copyFileSync(file("enriched", "ticker=VIX", `date=${CHANGED}`), holiday);
    expect((await check()).status).toBe("match");

    await withStores((stores) => writeDay(stores, "QQQ", CHANGED, 560));
    const live = file("enriched", "ticker=QQQ", `date=${DATES[26]}`);
    const old = readFileSync(live);
    const stale = await check();
    expect(stale.status).toBe("stale");
    expect(Object.keys(stale.groups)).toEqual(["QQQ"]);
    expect(stale.groups.QQQ).toMatchObject({ first: CHANGED, last: DATES.at(-1), sessions: 15 });
    expect(readFileSync(live).equals(old)).toBe(true);

    const backup = join(root, "backup");
    expect((await check("--repair", "--backup", backup)).status).toBe("match");
    expect((await check()).status).toBe("match");
    expect(JSON.parse(readFileSync(join(backup, "files.json"), "utf8"))).toHaveLength(15);
    expect(existsSync(holiday)).toBe(true);

    expect(await check("--restore", backup)).toEqual({ status: "restored", files: 15 });
    expect((await check()).staleValues).toBe(stale.staleValues);
  });

  it("checks a session older than the trading calendar", async () => {
    await withStores((stores) => writeDay(stores, "QQQ", "2021-12-20", 480));
    const report = await check("--tickers", "QQQ");
    expect(report.status).toBe("stale");
    expect(report.groups.QQQ.first).toBe("2021-12-20");
    expect(report.contextChecked).toBe(false);
  });

  it("keeps a provenance record true to the file it replaces", async () => {
    const market = join(root, "data", "market");
    const identity = { dataset: "enriched", partition: { ticker: "QQQ", date: DATES[30] } };
    const recorder = new mod.FilePartitionCommitStore(market);
    await withStores((stores) =>
      mod.runPartitionCommitAttempt({ attemptId: "seed", recorder }, () =>
        stores.enriched.compute("QQQ", DATES[30], DATES[30], { persistWatermark: false }),
      ),
    );
    expect((await recorder.inspectPartition(identity)).status).toBe("match");
    await withStores((stores) => writeDay(stores, "QQQ", CHANGED, 560));
    await check("--repair", "--backup", join(root, "backup"));
    const inspected = await recorder.inspectPartition(identity);
    expect(inspected.status).toBe("match");
    expect(inspected.receipt.receipt.classification).toBe("repair");
  });

  it("reports sessions behind a known split without failing or touching them", async () => {
    await withStores((stores) => writeDay(stores, "QQQ", CHANGED, 560));
    const report = await check("--known-split", `QQQ:${CHANGED}`);
    expect(report.status).toBe("match");
    expect(report.known.QQQ.sessions).toBe(15);
  });

  it("changes nothing when it must refuse", async () => {
    await withStores((stores) => writeDay(stores, "QQQ", CHANGED, 560));
    const live = file("enriched", "ticker=QQQ", `date=${DATES[26]}`);
    const old = readFileSync(live);
    await expect(
      check("--repair", "--backup", join(root, "data", "market", "backup")),
    ).rejects.toThrow(/outside the data root/);
    rmSync(dirname(file("spot", "ticker=QQQ", `date=${DATES[39]}`)), { recursive: true });
    await expect(check("--repair", "--backup", join(root, "backup"))).rejects.toThrow(
      /no usable prices; nothing was replaced/,
    );
    await expect(check("--tickers", "IWM")).rejects.toThrow(/no price files for IWM/);
    expect(readFileSync(live).equals(old)).toBe(true);
  });
});
