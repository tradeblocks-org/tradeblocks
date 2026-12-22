import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(__dirname, "../oi-backfill.mjs");
const DIST = resolve(__dirname, "../../packages/mcp-server/dist/test-exports.js");

const { main, parseArgs, readPartitionRoots } = await import(pathToFileURL(SCRIPT).href);
const dist = await import(pathToFileURL(DIST).href);

// An ordinary week: every weekday is a session, so every weekday has a partition.
const WEEK = ["2026-04-08", "2026-04-09", "2026-04-10", "2026-04-13", "2026-04-14"];

describe("open-interest backfill", () => {
  let root;
  let calls;
  let openInterest;
  let market;
  let savedCredentials;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "oi-backfill-"));
    calls = [];
    openInterest = 10;
    savedCredentials = process.env.THETADATA_CREDENTIALS_FILE;
    process.env.THETADATA_CREDENTIALS_FILE = "unused";
    jest.spyOn(console, "log").mockImplementation(() => {});
    // The real store and partition writer; only the vendor call is replaced.
    market = {
      ParquetOiDailyStore: dist.ParquetOiDailyStore,
      resolveMarketDir: dist.resolveMarketDir,
      TickerRegistry: dist.TickerRegistry,
      ThetaMddsClient: class {
        async connect() {}
        close() {}
      },
      optionHistoryOpenInterest: async (_client, { symbol, startDate, endDate }) => {
        calls.push(symbol);
        return WEEK.filter((date) => date >= startDate && date <= endDate).flatMap((date) =>
          ["call", "put"].map((right) => ({
            ticker: `${symbol}260619${right === "call" ? "C" : "P"}05000000`,
            date,
            expiration: "2026-06-19",
            strike: 5000,
            right,
            openInterest,
          })),
        );
      },
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (savedCredentials === undefined) delete process.env.THETADATA_CREDENTIALS_FILE;
    else process.env.THETADATA_CREDENTIALS_FILE = savedCredentials;
    rmSync(root, { recursive: true, force: true });
  });

  const run = (roots, ...extra) =>
    main(
      [
        ...["--roots", roots, "--start", WEEK[0], "--end", WEEK.at(-1)],
        ...["--store-root", root, "--logfile", join(root, "run.log"), ...extra],
      ],
      market,
    );
  const partitionDir = (date) =>
    join(root, "market", "option_oi_daily", "underlying=SPX", `date=${date}`);
  const file = (date) => join(partitionDir(date), "data.parquet");

  async function query(work) {
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      return await work(conn);
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  }
  const rootsByDate = () =>
    query(async (conn) => {
      const out = {};
      for (const date of WEEK) out[date] = [...(await readPartitionRoots(conn, file(date)))].sort();
      return out;
    });
  const everyDate = (roots) => Object.fromEntries(WEEK.map((date) => [date, roots]));

  it("writes both families when the weeklies come first", async () => {
    await run("SPXW SPX");
    expect(calls).toEqual(["SPXW", "SPX"]);
    expect(await rootsByDate()).toEqual(everyDate(["SPX", "SPXW"]));
  });

  it("writes both families when the monthlies come first", async () => {
    await run("SPX SPXW");
    expect(calls).toEqual(["SPX", "SPXW"]);
    expect(await rootsByDate()).toEqual(everyDate(["SPX", "SPXW"]));
  });

  it("fetches nothing on a repeat run", async () => {
    await run("SPXW SPX");
    calls = [];
    await run("SPXW SPX");
    expect(calls).toEqual([]);
    expect(await rootsByDate()).toEqual(everyDate(["SPX", "SPXW"]));
  });

  it("fetches only the missing family and keeps the rows already there", async () => {
    await run("SPXW");
    calls = [];
    openInterest = 99;
    await run("SPXW SPX");
    expect(calls).toEqual(["SPX"]);
    const rows = await query(async (conn) =>
      (
        await conn.runAndReadAll(
          `SELECT ticker, CAST(open_interest AS INTEGER)
             FROM read_parquet($1, hive_partitioning=false) ORDER BY ticker`,
          [file(WEEK[0])],
        )
      ).getRows(),
    );
    expect(rows).toEqual([
      ["SPX260619C05000000", 99],
      ["SPX260619P05000000", 99],
      ["SPXW260619C05000000", 10],
      ["SPXW260619P05000000", 10],
    ]);
  });

  it("treats an unreadable file as missing, logs it, and keeps the original bytes", async () => {
    await run("SPXW SPX");
    writeFileSync(file(WEEK[2]), "not parquet");
    calls = [];
    await run("SPXW SPX");
    expect(calls).toEqual(["SPXW", "SPX"]);
    expect(await rootsByDate()).toEqual(everyDate(["SPX", "SPXW"]));
    expect(readFileSync(join(root, "run.log"), "utf8")).toMatch(
      /\[SPXW\] 2026-04-10 UNREADABLE partition, treating as missing/,
    );
    const aside = readdirSync(partitionDir(WEEK[2])).filter((name) => /unreadable/.test(name));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(partitionDir(WEEK[2]), aside[0]), "utf8")).toBe("not parquet");
  });

  it.each([
    ["bare", ["--no-resume"], ["SPX"]],
    ["true", ["--no-resume", "true"], ["SPX"]],
    ["=true", ["--no-resume=true"], ["SPX"]],
    ["false", ["--no-resume", "false"], []],
    ["=false", ["--no-resume=false"], []],
  ])("--no-resume %s decides whether a covered chunk is refetched", async (_l, flag, fetched) => {
    await run("SPX");
    calls = [];
    await run("SPX", ...flag);
    expect(calls).toEqual(fetched);
  });

  it("does not swallow the option after a bare --no-resume", () => {
    expect(parseArgs(["--no-resume", "--roots", "SPX"])).toEqual({
      "no-resume": true,
      roots: "SPX",
    });
  });

  it("refuses a --no-resume value that is neither true nor false", () => {
    const result = spawnSync(process.execPath, [SCRIPT, "--no-resume", "maybe"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/--no-resume must be true or false/);
  });
});
