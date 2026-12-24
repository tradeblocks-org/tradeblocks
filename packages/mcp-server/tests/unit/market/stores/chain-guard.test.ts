/**
 * A stored option chain can only get better (made-up data only).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { DuckDBInstance } from "@duckdb/node-api";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  withMarketPartitionLock,
  writeChainPartition,
} from "../../../../src/db/market-datasets.ts";
import { runPartitionCommitAttempt } from "../../../../src/market/provenance/partition-commit-attempt.ts";
import { FilePartitionCommitStore } from "../../../../src/market/provenance/partition-commit-store.ts";
import { MarketIngestor } from "../../../../src/market/ingestor/index.ts";
import { createMarketStores } from "../../../../src/market/stores/index.ts";
import { isKnownNonTradingDay } from "../../../../src/market/stores/coverage.ts";
import { ParquetChainStore } from "../../../../src/market/stores/parquet-chain-store.ts";
import type { ContractRow } from "../../../../src/market/stores/types.ts";
import type { MarketDataProvider } from "../../../../src/utils/market-provider.ts";
import {
  buildStoreFixture,
  type FixtureHandle,
} from "../../../fixtures/market-stores/build-fixture.ts";

// Tuesday to Friday; Monday 2026-01-19 was a holiday, 01-17 and 01-18 a weekend.
const FRI = "2026-01-16";
const HOLIDAY = "2026-01-19";
const TUE = "2026-01-20";
const WED = "2026-01-21";

let fixture: FixtureHandle;
let store: ParquetChainStore;
let warn: ReturnType<typeof jest.spyOn>;

beforeEach(async () => {
  fixture = await buildStoreFixture({ parquetMode: true });
  store = new ParquetChainStore(fixture.ctx);
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  fixture.cleanup();
});

function chain(date: string, count: number, first = 0): ContractRow[] {
  return Array.from({ length: count }, (_, i) => ({
    underlying: "SPX",
    date,
    ticker: `SPXW260320C0${5000 + first + i}000`,
    contract_type: "call" as const,
    strike: 5000 + first + i,
    expiration: "2026-03-20",
    dte: 60,
    exercise_style: "european",
  }));
}
// Captured before any lock is held, so what it starts counts as another writer.
const lockFree = AsyncLocalStorage.snapshot();
const fileOf = (date: string) =>
  join(fixture.ctx.dataDir, `market/option_chain/underlying=SPX/date=${date}/data.parquet`);
const strikes = async (date: string) =>
  (await store.readChain("SPX", date)).map((row) => row.strike).sort((a, b) => a - b);

describe("copies", () => {
  it("drops exact copies and counts the contracts written", async () => {
    const rows = chain(TUE, 10);
    expect(await store.writeChain("SPX", TUE, [...rows, ...rows])).toEqual({ rowCount: 10 });
    expect(await strikes(TUE)).toHaveLength(10);
  });

  it("drops copies from an import too", async () => {
    await store.writeChain("SPX", TUE, chain(TUE, 4));
    const select = `SELECT * REPLACE ('${WED}' AS date)
      FROM read_parquet('${fileOf(TUE)}', hive_partitioning=false)`;
    expect(
      await store.writeFromSelect(
        { underlying: "SPX", date: WED },
        `${select} UNION ALL ${select}`,
      ),
    ).toEqual({ rowCount: 4 });
  });

  it("accepts the clean-up of a stored file that holds contracts twice", async () => {
    const seed = `SELECT 'SPX' AS underlying, '${TUE}' AS date, 'SPXW' || i AS ticker, 'call' AS contract_type,
      i::DOUBLE AS strike, '2026-03-20' AS expiration, 60::INTEGER AS dte, 'european' AS exercise_style
      FROM range(10) t(i)`;
    // Written past the store, the way the old files were.
    const { rowCount } = await writeChainPartition(fixture.ctx.conn, {
      dataDir: fixture.ctx.dataDir,
      underlying: "SPX",
      date: TUE,
      selectQuery: `${seed} UNION ALL ${seed} UNION ALL ${seed}`,
    });
    expect(rowCount).toBe(30);
    expect(
      await store.writeFromSelect(
        { underlying: "SPX", date: TUE },
        `SELECT * FROM read_parquet('${fileOf(TUE)}', hive_partitioning=false)`,
      ),
    ).toEqual({ rowCount: 10 });
    expect(await strikes(TUE)).toHaveLength(10);
  });
});

describe("a contract with different details", () => {
  it("is left out and named; the others are saved", async () => {
    const rows = chain(TUE, 5);
    await expect(
      store.writeChain("SPX", TUE, [...rows, { ...rows[2], dte: 61 }]),
    ).rejects.toMatchObject({
      name: "ChainRefusedError",
      message: expect.stringMatching(
        /underlying=SPX date=2026-01-20: 1 contract\(s\).*different details.*SPXW260320C05002000/,
      ),
      saved: true,
      writtenRows: 4,
      refusedRows: 2,
    });
    expect(await strikes(TUE)).toEqual([5000, 5001, 5003, 5004]);
  });

  it("keeps its stored row", async () => {
    await store.writeChain("SPX", TUE, chain(TUE, 5));
    const rows = chain(TUE, 6);
    await expect(
      store.writeChain("SPX", TUE, [
        ...rows,
        { ...rows[2], strike: 9999 },
        { ...rows[2], strike: 8888 },
      ]),
    ).rejects.toMatchObject({ saved: true, writtenRows: 6 });
    expect(await strikes(TUE)).toEqual([5000, 5001, 5002, 5003, 5004, 5005]);
  });
});

describe("days without trading", () => {
  it("knows weekends and closures, and leaves weekdays outside the calendar open", () => {
    expect([FRI, "2026-01-17", "2026-01-18", HOLIDAY, TUE].map(isKnownNonTradingDay)).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    expect(isKnownNonTradingDay("2021-12-24")).toBe(false);
    expect(isKnownNonTradingDay("2021-12-25")).toBe(true);
  });

  it.each(["2026-01-18", HOLIDAY])("refuses %s for a download and an import", async (date) => {
    const refusal = {
      name: "ChainRefusedError",
      saved: false,
      message: expect.stringMatching(/not a trading day/),
    };
    await expect(store.writeChain("SPX", date, chain(date, 3))).rejects.toMatchObject(refusal);
    await expect(
      store.writeFromSelect({ underlying: "SPX", date }, "SELECT 1"),
    ).rejects.toMatchObject(refusal);
    expect(existsSync(dirname(fileOf(date)))).toBe(false);
  });
});

describe("a short chain", () => {
  it("never replaces a full one, not even a single row", async () => {
    await store.writeChain("SPX", TUE, chain(TUE, 100));
    const before = readFileSync(fileOf(TUE));
    for (const count of [1, 49]) {
      await expect(store.writeChain("SPX", TUE, chain(TUE, count))).rejects.toMatchObject({
        name: "ChainRefusedError",
        saved: false,
        writtenRows: 0,
        refusedRows: count,
        message: expect.stringMatching(
          new RegExp(
            `stored chain kept.*${count} distinct contracts.*stored one 100.*intended, move .*aside`,
          ),
        ),
      });
      expect(readFileSync(fileOf(TUE))).toEqual(before);
    }
    expect(await store.writeChain("SPX", TUE, chain(TUE, 50))).toEqual({ rowCount: 50 });
  });

  it("cannot pass by repeating its rows", async () => {
    await store.writeChain("SPX", TUE, chain(TUE, 100));
    const few = chain(TUE, 30);
    await expect(
      store.writeChain("SPX", TUE, [...few, ...few, ...few, ...few]),
    ).rejects.toMatchObject({ saved: false });
    expect(await strikes(TUE)).toHaveLength(100);
  });

  it("refuses an import without any contract", async () => {
    await expect(
      store.writeFromSelect(
        { underlying: "SPX", date: TUE },
        "SELECT 'x' AS ticker, 1 AS strike WHERE false",
      ),
    ).rejects.toMatchObject({ saved: false, message: expect.stringMatching(/no usable contract/) });
    expect(existsSync(fileOf(TUE))).toBe(false);
  });

  it("is saved for a new day, but reported against the previous session", async () => {
    // A file on the holiday in between is not a session to compare with.
    await store.writeChain("SPX", FRI, chain(FRI, 100));
    mkdirSync(dirname(fileOf(HOLIDAY)), { recursive: true });
    writeFileSync(fileOf(HOLIDAY), "not a chain");
    await expect(store.writeChain("SPX", TUE, chain(TUE, 49))).rejects.toMatchObject({
      saved: true,
      writtenRows: 49,
      refusedRows: 0,
      message: expect.stringMatching(
        /date=2026-01-20: saved, but probably incomplete: 49 distinct.*2026-01-16 has 100/,
      ),
    });
    expect(await strikes(TUE)).toHaveLength(49);
  });

  it("stays reported when the same short chain comes again, and ends with a full one", async () => {
    await store.writeChain("SPX", FRI, chain(FRI, 100));
    for (let i = 0; i < 2; i++) {
      await expect(store.writeChain("SPX", TUE, chain(TUE, 40))).rejects.toMatchObject({
        saved: true,
      });
    }
    expect(await store.writeChain("SPX", TUE, chain(TUE, 98))).toEqual({ rowCount: 98 });
  });

  it("accepts half of the previous session, and a first day without one", async () => {
    expect(await store.writeChain("SPX", FRI, chain(FRI, 100))).toEqual({ rowCount: 100 });
    expect(await store.writeChain("SPX", TUE, chain(TUE, 50))).toEqual({ rowCount: 50 });
  });

  it("saves and reports a chain it cannot compare", async () => {
    await store.writeChain("SPX", FRI, chain(FRI, 5));
    writeFileSync(fileOf(FRI), "damaged");
    await expect(store.writeChain("SPX", TUE, chain(TUE, 5))).rejects.toMatchObject({
      saved: true,
      message: expect.stringMatching(/not compared: the chain of 2026-01-16 could not be read/),
    });
    expect(await strikes(TUE)).toHaveLength(5);
  });
});

describe("an empty or damaged day", () => {
  it("refuses no contracts on a trading day, with or without a stored chain", async () => {
    const refusal = { name: "ChainRefusedError", saved: false, writtenRows: 0 };
    await expect(store.writeChain("SPX", TUE, [])).rejects.toMatchObject(refusal);
    await store.writeChain("SPX", TUE, chain(TUE, 5));
    await expect(store.writeChain("SPX", TUE, [])).rejects.toMatchObject(refusal);
    expect(await strikes(TUE)).toHaveLength(5);
  });

  it("does not judge a weekday outside the calendar, which may have been a holiday", async () => {
    expect(await store.writeChain("SPX", "2019-07-04", [])).toEqual({ rowCount: 0 });
  });

  it("names a damaged stored file and how to recover, and leaves it alone", async () => {
    await store.writeChain("SPX", TUE, chain(TUE, 5));
    writeFileSync(fileOf(TUE), "damaged");
    await expect(store.writeChain("SPX", TUE, chain(TUE, 5))).rejects.toMatchObject({
      name: "ChainRefusedError",
      saved: false,
      message: expect.stringMatching(/stored chain could not be read.*move .*data\.parquet aside/s),
    });
    expect(readFileSync(fileOf(TUE), "utf8")).toBe("damaged");
  });

  it("records copies as no loss and a contract not taken as dropped", async () => {
    const recorder = new FilePartitionCommitStore(join(fixture.ctx.dataDir, "market"));
    const rows = chain(TUE, 4);
    const attempt = await runPartitionCommitAttempt({ attemptId: "copies", recorder }, () =>
      store.writeChain("SPX", TUE, [...rows, ...rows]),
    );
    expect(attempt.receipts[0].receipt.quality).toEqual({
      inputRows: 4,
      writtenRows: 4,
      droppedRows: 0,
    });
  });
});

describe("two writers", () => {
  it("runs an import that reads its own target under the lock", async () => {
    await store.writeChain("SPX", TUE, chain(TUE, 10));
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      const other = new ParquetChainStore({ ...fixture.ctx, conn });
      let rewrite: Promise<unknown> = Promise.resolve();
      // The rewrite starts while the lock is held and must see the 12 contracts written under it.
      await withMarketPartitionLock(
        fixture.ctx.dataDir,
        "option_chain",
        { underlying: "SPX", date: TUE },
        async () => {
          rewrite = lockFree(() =>
            other.writeFromSelect(
              { underlying: "SPX", date: TUE },
              `SELECT * FROM read_parquet('${fileOf(TUE)}', hive_partitioning=false)`,
            ),
          );
          await new Promise((resolve) => setTimeout(resolve, 100));
          await store.writeChain("SPX", TUE, chain(TUE, 12));
        },
      );
      expect(await rewrite).toEqual({ rowCount: 12 });
      expect(await strikes(TUE)).toHaveLength(12);
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  });

  it("cannot slip a short chain past a full one, and leave no lock in the market folder", async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      const other = new ParquetChainStore({ ...fixture.ctx, conn });
      const results = await Promise.allSettled([
        store.writeChain("SPX", TUE, chain(TUE, 100)),
        other.writeChain("SPX", TUE, chain(TUE, 10)),
      ]);
      expect(results[0].status).toBe("fulfilled");
      expect(await strikes(TUE)).toHaveLength(100);
      expect(readdirSync(join(fixture.ctx.dataDir, "market"))).toEqual(["option_chain"]);
      expect(existsSync(join(fixture.ctx.dataDir, "market.locks"))).toBe(true);
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  });
});

describe("MarketIngestor", () => {
  const asked: string[] = [];
  const ingestor = (counts: Record<string, number>) => {
    asked.length = 0;
    const provider: MarketDataProvider = {
      name: "fake",
      capabilities: () => ({
        tradeBars: true,
        quotes: true,
        greeks: false,
        flatFiles: false,
        bulkByRoot: false,
        perTicker: true,
        minuteBars: true,
        dailyBars: true,
      }),
      fetchBars: async ({ ticker }) => [
        { ticker, date: TUE, time: "09:30", open: 1, high: 2, low: 1, close: 2, volume: 0 },
      ],
      fetchOptionSnapshot: async () => ({
        contracts: [],
        underlying_price: 0,
        underlying_ticker: "",
      }),
      fetchContractList: async ({ underlying, as_of }) => {
        asked.push(as_of);
        if (counts[`${underlying} ${as_of}`] < 0) throw new Error("connection reset");
        return { underlying, contracts: chain(as_of, counts[`${underlying} ${as_of}`] ?? 100) };
      },
    };
    return new MarketIngestor({
      stores: createMarketStores(fixture.ctx),
      dataRoot: fixture.ctx.dataDir,
      providerFactory: () => provider,
    });
  };

  it("skips and lists the weekend and holiday inside a range", async () => {
    const result = await ingestor({}).ingestChain({ underlyings: ["SPX"], from: FRI, to: TUE });
    expect(result).toMatchObject({
      status: "ok",
      rowsWritten: 200,
      details: { nonTradingDays: ["2026-01-17", "2026-01-18", HOLIDAY] },
    });
    expect(asked).toEqual([FRI, TUE]);
  });

  it("says that a request for closed days only was skipped", async () => {
    const result = await ingestor({}).ingestChain({
      underlyings: ["SPX"],
      from: "2026-01-17",
      to: HOLIDAY,
    });
    expect(result).toMatchObject({
      status: "skipped",
      rowsWritten: 0,
      details: { reason: "non_trading_day" },
    });
    expect(asked).toEqual([]);
  });

  it("finishes the later days after a refused one, then fails with the list", async () => {
    await store.writeChain("SPX", TUE, chain(TUE, 100));
    const result = await ingestor({ [`SPX ${TUE}`]: 1 }).ingestChain({
      underlyings: ["SPX"],
      from: FRI,
      to: WED,
    });
    expect(result).toMatchObject({
      status: "error",
      rowsWritten: 200,
      error: expect.stringMatching(/date=2026-01-20: stored chain kept/),
      details: { reason: "chain_refused", nonTradingDays: expect.any(Array) },
    });
    expect(await strikes(WED)).toHaveLength(100);
    expect(await strikes(TUE)).toHaveLength(100);
  });

  it("still names a refused day when the provider breaks later in the range", async () => {
    await store.writeChain("SPX", TUE, chain(TUE, 100));
    await expect(
      ingestor({ [`SPX ${TUE}`]: 1, [`SPX ${WED}`]: -1 }).ingestChain({
        underlyings: ["SPX"],
        from: FRI,
        to: WED,
      }),
    ).rejects.toThrow(
      /connection reset; refused before that: .*date=2026-01-20: stored chain kept/,
    );
  });

  it("fails a refresh whose first chain is short, saves it and finishes the other names", async () => {
    for (const underlying of ["SPX", "QQQ"]) {
      await store.writeChain(underlying, FRI, chain(FRI, 100));
    }
    const result = await ingestor({ [`SPX ${TUE}`]: 8 }).refresh({
      asOf: TUE,
      spotTickers: ["SPX"],
      chainUnderlyings: ["SPX", "QQQ"],
      computeVixContext: false,
    });
    expect(result.status).toBe("error");
    expect(result.errors).toEqual([
      expect.stringMatching(/^chain SPX: .*saved, but probably incomplete: 8 distinct/),
    ]);
    expect(result.perOperation.chain.map((r) => [r.status, r.rowsWritten])).toEqual([
      ["error", 8],
      ["ok", 100],
    ]);
  });

  it("fails a refresh whose chain comes back empty, and finishes the other names", async () => {
    await store.writeChain("SPX", FRI, chain(FRI, 100));
    const result = await ingestor({ [`SPX ${TUE}`]: 0 }).refresh({
      asOf: TUE,
      spotTickers: ["SPX"],
      chainUnderlyings: ["SPX", "QQQ"],
      computeVixContext: false,
    });
    expect(result.status).toBe("error");
    expect(result.errors).toEqual([
      expect.stringMatching(/^chain SPX: .*2026-01-20: no contracts were delivered/),
    ]);
    expect(result.perOperation.chain.map((r) => [r.status, r.rowsWritten])).toEqual([
      ["error", 0],
      ["ok", 100],
    ]);
  });

  it("lists empty weekdays outside the calendar instead of failing the backfill", async () => {
    const result = await ingestor({ "SPX 2019-07-04": 0 }).ingestChain({
      underlyings: ["SPX"],
      from: "2019-07-03",
      to: "2019-07-05",
    });
    expect(result).toMatchObject({
      status: "ok",
      rowsWritten: 200,
      details: { emptyDays: ["2019-07-04"] },
    });
  });

  it("reports a refused chain import as an error", async () => {
    const result = await ingestor({}).ingestFlatFile({
      filePath: "/unused.csv",
      datasetType: "option_chain",
      selectSql: "SELECT 1 AS ticker",
      partition: { underlying: "SPX", date: HOLIDAY },
    });
    expect(result).toMatchObject({
      status: "error",
      rowsWritten: 0,
      error: expect.stringMatching(/not a trading day/),
    });
  });
});
