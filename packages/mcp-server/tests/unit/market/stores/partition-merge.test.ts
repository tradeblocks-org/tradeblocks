/**
 * A repeat write must never leave less than what was stored (made-up data only).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { DuckDBInstance } from "@duckdb/node-api";
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { withMarketPartitionLock } from "../../../../src/db/market-datasets.ts";
import { partitionLocksRoot } from "../../../../src/market/provenance/partition-lock.ts";
import { runPartitionCommitAttempt } from "../../../../src/market/provenance/partition-commit-attempt.ts";
import { FilePartitionCommitStore } from "../../../../src/market/provenance/partition-commit-store.ts";
import { MarketIngestor } from "../../../../src/market/ingestor/index.ts";
import { createMarketStores } from "../../../../src/market/stores/index.ts";
import {
  ParquetSpotStore,
  inferBarMinutes,
} from "../../../../src/market/stores/parquet-spot-store.ts";
import { ParquetQuoteStore } from "../../../../src/market/stores/parquet-quote-store.ts";
import type { BarRow, QuoteRow } from "../../../../src/market/stores/types.ts";
import type { MarketDataProvider } from "../../../../src/utils/market-provider.ts";
import {
  buildStoreFixture,
  type FixtureHandle,
} from "../../../fixtures/market-stores/build-fixture.ts";

const DATE = "2025-01-07";
const CALL = "SPXW250107C05000000";
const PUT = "SPXW250107P05000000";

function minuteAt(index: number): string {
  const total = 9 * 60 + 30 + index;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function quotes(
  ticker: string,
  from: number,
  count: number,
  bid: number,
  extra: Partial<QuoteRow> = {},
): QuoteRow[] {
  return Array.from({ length: count }, (_, i) => ({
    occ_ticker: ticker,
    timestamp: `${DATE} ${minuteAt(from + i)}`,
    bid,
    ask: bid + 1,
    ...extra,
  }));
}

function bars(ticker: string, from: number, count: number, close: number, step = 1): BarRow[] {
  return Array.from({ length: count }, (_, i) => ({
    ticker,
    date: DATE,
    time: minuteAt(from + i * step),
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 0,
  }));
}

const THETA: Partial<QuoteRow> = {
  source: "nbbo",
  delta: 0.5,
  gamma: 0.1,
  theta: -0.1,
  vega: 0.2,
  iv: 0.2,
  greeks_source: "thetadata",
};

let fixture: FixtureHandle;
let warn: ReturnType<typeof jest.spyOn>;

beforeEach(async () => {
  fixture = await buildStoreFixture({ parquetMode: true });
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  fixture.cleanup();
});

describe("quote partitions", () => {
  let store: ParquetQuoteStore;
  const read = async (ticker = CALL) =>
    (await store.readQuotes([ticker], DATE, DATE)).get(ticker) ?? [];

  beforeEach(() => {
    store = new ParquetQuoteStore(fixture.ctx);
  });

  it("keeps 390 stored minutes when the same source sends 5 again", async () => {
    await store.writeQuotes("SPX", DATE, quotes(CALL, 0, 390, 10));
    await store.writeQuotes("SPX", DATE, quotes(CALL, 100, 5, 20));
    const rows = await read();
    expect(rows).toHaveLength(390);
    expect(rows.filter((row) => row.bid === 20).map((row) => row.timestamp)).toEqual(
      Array.from({ length: 5 }, (_, i) => `${DATE} ${minuteAt(100 + i)}`),
    );
  });

  it("refuses a shorter download from another source, saves the rest and names it", async () => {
    await store.writeQuotes("SPX", DATE, quotes(CALL, 0, 390, 10, THETA));
    const synthetic = { source: "synth_close" as const };
    await expect(
      store.writeQuotes("SPX", DATE, [
        ...quotes(CALL, 0, 5, 20, synthetic),
        ...quotes(PUT, 0, 5, 30, synthetic),
      ]),
    ).rejects.toMatchObject({
      name: "StoredDataKeptError",
      message: expect.stringMatching(/underlying=SPX date=2025-01-07.*SPXW250107C05000000/),
      writtenRows: 5,
      refusedRows: 5,
      kept: [
        {
          name: CALL,
          storedMinutes: 390,
          incomingMinutes: 5,
          missingMinutes: 385,
          storedSource: "thetadata/nbbo",
          incomingSource: "massive/synth_close",
        },
      ],
    });
    const kept = await read();
    expect(kept).toHaveLength(390);
    expect(kept.every((row) => row.bid === 10 && row.greeks_source === "thetadata")).toBe(true);
    expect(await read(PUT)).toHaveLength(5);
  });

  it("leaves the file untouched when every contract is refused", async () => {
    await store.writeQuotes("SPX", DATE, quotes(CALL, 0, 3, 10, THETA));
    const file = join(
      fixture.ctx.dataDir,
      `market/option_quote_minutes/underlying=SPX/date=${DATE}/data.parquet`,
    );
    const before = readFileSync(file);
    await expect(
      store.writeQuotes("SPX", DATE, quotes(CALL, 0, 2, 20, { source: "synth_close" })),
    ).rejects.toMatchObject({ name: "StoredDataKeptError", writtenRows: 0 });
    expect(readFileSync(file)).toEqual(before);
  });

  it("takes another source that covers every stored minute, without mixing", async () => {
    await store.writeQuotes("SPX", DATE, quotes(CALL, 0, 3, 10, THETA));
    await store.writeQuotes("SPX", DATE, quotes(CALL, 0, 4, 20, { source: "synth_close" }));
    const rows = await read();
    expect(rows.map((row) => row.source)).toEqual(Array(4).fill("synth_close"));
  });

  it("treats an unlabelled download as another source than a labelled one", async () => {
    await store.writeQuotes("SPX", DATE, quotes(CALL, 0, 3, 10, THETA));
    await expect(store.writeQuotes("SPX", DATE, quotes(CALL, 0, 2, 20))).rejects.toMatchObject({
      name: "StoredDataKeptError",
    });
    expect((await read()).map((row) => row.bid)).toEqual([10, 10, 10]);
  });

  it("merges another greeks revision of the same source, each row keeping its own", async () => {
    const computed = { ...THETA, greeks_source: "computed" as const };
    await store.writeQuotes(
      "SPX",
      DATE,
      quotes(CALL, 0, 3, 10, { ...computed, greeks_revision: 2 }),
    );
    await store.writeQuotes(
      "SPX",
      DATE,
      quotes(CALL, 1, 1, 20, { ...computed, greeks_revision: 3 }),
    );
    expect((await read()).map((row) => [row.bid, row.greeks_revision])).toEqual([
      [10, 2],
      [20, 3],
      [10, 2],
    ]);
  });

  it("merges a whole-file import by default and replaces only on request, with a log", async () => {
    const select = (from: number, to: number) =>
      `SELECT 'SPX' AS underlying, '${DATE}' AS date, '${CALL}' AS ticker,
              '09:' || lpad(CAST(i AS VARCHAR), 2, '0') AS time, 5.0::DOUBLE AS bid, 6.0::DOUBLE AS ask
         FROM range(${from}, ${to}) AS t(i)`;
    const partition = { underlying: "SPX", date: DATE };
    await store.writeFromSelect(partition, select(30, 40));
    expect(await store.writeFromSelect(partition, select(30, 32))).toEqual({ rowCount: 2 });
    expect(await read()).toHaveLength(10);
    expect(warn).not.toHaveBeenCalled();

    await store.writeFromSelect(partition, select(31, 40), { replaceExisting: true });
    expect((await read()).map((row) => row.timestamp.slice(11))).not.toContain("09:30");
    expect(await read()).toHaveLength(9);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/replaced stored quotes on request.*removed 10 rows.*wrote 9 rows/),
    );
  });

  it("loses nothing when two writers meet on one partition", async () => {
    const otherInstance = await DuckDBInstance.create(":memory:");
    const conn = await otherInstance.connect();
    try {
      const other = new ParquetQuoteStore({ ...fixture.ctx, conn });
      await store.writeQuotes("SPX", DATE, quotes(CALL, 0, 1, 1));
      await Promise.all([
        store.writeQuotes("SPX", DATE, quotes(CALL, 1, 50, 10)),
        other.writeQuotes("SPX", DATE, quotes(CALL, 51, 50, 20)),
        store.writeQuotes("SPX", DATE, quotes(PUT, 0, 50, 30)),
      ]);
      expect(await read()).toHaveLength(101);
      expect(await read(PUT)).toHaveLength(50);
    } finally {
      conn.closeSync();
      otherInstance.closeSync();
    }
  });
});

describe("spot partitions", () => {
  let store: ParquetSpotStore;
  const read = () => store.readBars("SPX", DATE, DATE);

  beforeEach(() => {
    store = new ParquetSpotStore(fixture.ctx);
  });

  it("keeps 390 stored minutes when 5 arrive again", async () => {
    await store.writeBars("SPX", DATE, bars("SPX", 0, 390, 100));
    await store.writeBars("SPX", DATE, bars("SPX", 10, 5, 200));
    const rows = await read();
    expect(rows).toHaveLength(390);
    expect(rows.filter((row) => row.close === 200)).toHaveLength(5);
  });

  it("merges one minute when the caller names the bar size", async () => {
    await store.writeBars("SPX", DATE, bars("SPX", 0, 10, 100));
    await store.writeBars("SPX", DATE, bars("SPX", 3, 1, 200), { barMinutes: 1 });
    expect((await read()).map((row) => row.close)).toEqual([
      100, 100, 100, 200, 100, 100, 100, 100, 100, 100,
    ]);
  });

  it("refuses a daily bar and 5-minute bars on top of minute bars", async () => {
    await store.writeBars("SPX", DATE, bars("SPX", 0, 390, 100));
    const daily: BarRow = { ...bars("SPX", 0, 1, 500)[0], time: undefined };
    await expect(store.writeBars("SPX", DATE, [daily])).rejects.toMatchObject({
      name: "StoredDataKeptError",
      message: expect.stringMatching(/1-minute bars.*daily bars/),
    });
    await expect(store.writeBars("SPX", DATE, bars("SPX", 0, 78, 500, 5))).rejects.toMatchObject({
      name: "StoredDataKeptError",
    });
    const rows = await read();
    expect(rows).toHaveLength(390);
    expect(rows.every((row) => row.close === 100)).toBe(true);
  });

  it("lets minute bars replace a stored daily bar they cover", async () => {
    await store.writeBars("SPX", DATE, [{ ...bars("SPX", 0, 1, 500)[0], time: undefined }]);
    await store.writeBars("SPX", DATE, bars("SPX", 0, 390, 100));
    const rows = await read();
    expect(rows).toHaveLength(390);
    expect(rows[0].close).toBe(100);
  });

  it("replaces a day only on request and logs the removed minute", async () => {
    const select = (from: number, to: number) =>
      `SELECT 'SPX' AS ticker, '${DATE}' AS date, '09:' || lpad(CAST(i AS VARCHAR), 2, '0') AS time,
              1.0::DOUBLE AS open, 1.0::DOUBLE AS high, 1.0::DOUBLE AS low, 1.0::DOUBLE AS close,
              NULL::DOUBLE AS bid, NULL::DOUBLE AS ask FROM range(${from}, ${to}) AS t(i)`;
    const partition = { ticker: "SPX", date: DATE };
    await store.writeFromSelect(partition, select(30, 40));
    await store.writeFromSelect(partition, select(31, 40));
    expect(await read()).toHaveLength(10);
    await store.writeFromSelect(partition, select(31, 40), { replaceExisting: true });
    expect(await read()).toHaveLength(9);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/1 removed \(09:30\)/));
  });

  it("loses nothing when two writers meet on one day", async () => {
    // Each writer has its own connection, like two processes. Two inserts with parameters that
    // overlap on one DuckDB connection can fail ("Failed to execute prepared statement").
    const otherInstance = await DuckDBInstance.create(":memory:");
    const conn = await otherInstance.connect();
    try {
      const other = new ParquetSpotStore({ ...fixture.ctx, conn });
      await store.writeBars("SPX", DATE, bars("SPX", 0, 2, 100));
      await Promise.all([
        store.writeBars("SPX", DATE, bars("SPX", 2, 50, 100)),
        other.writeBars("SPX", DATE, bars("SPX", 52, 50, 100)),
      ]);
      expect(await read()).toHaveLength(102);
    } finally {
      conn.closeSync();
      otherInstance.closeSync();
    }
  });

  it("writes the first import into an empty data folder", async () => {
    rmSync(join(fixture.ctx.dataDir, "market"), { recursive: true });
    await store.writeBars("SPX", DATE, bars("SPX", 0, 3, 100));
    await new ParquetQuoteStore(fixture.ctx).writeQuotes("SPX", DATE, quotes(CALL, 0, 3, 10));
    expect(await read()).toHaveLength(3);
  });

  it("infers the bar size from the smallest step", () => {
    expect(inferBarMinutes(["09:30", "09:31", "10:00"])).toBe(1);
    expect(inferBarMinutes(["10:00", "09:30", "09:35:00"])).toBe(5);
    expect(inferBarMinutes(["09:30"])).toBeNull();
    expect(inferBarMinutes([])).toBeNull();
  });
});

describe("partition lock", () => {
  const partition = { ticker: "SPX", date: DATE };
  const market = () => join(fixture.ctx.dataDir, "market");
  const lockEntries = () =>
    (readdirSync(market(), { recursive: true }) as string[]).filter((name) =>
      /lock|claims|released|quarantine|owner\.json|ticket\.json/.test(name),
    );

  it("leaves nothing of a lock inside the market folder", async () => {
    const spot = new ParquetSpotStore(fixture.ctx);
    const quote = new ParquetQuoteStore(fixture.ctx);
    await spot.writeBars("SPX", DATE, bars("SPX", 0, 3, 100));
    await spot.writeBars("SPX", DATE, bars("SPX", 1, 3, 200));
    await quote.writeQuotes("SPX", DATE, quotes(CALL, 0, 3, 10));
    expect(readdirSync(market()).sort()).toEqual(["option_quote_minutes", "spot"]);

    // Publishing keeps its receipts in the market folder, but not its lock.
    await runPartitionCommitAttempt(
      { attemptId: "lock-place", recorder: new FilePartitionCommitStore(market()) },
      () => spot.writeBars("SPX", DATE, bars("SPX", 0, 5, 300)),
    );
    expect(existsSync(join(market(), ".provenance", "heads"))).toBe(true);
    expect(lockEntries()).toEqual([]);
    expect(await partitionLocksRoot(market())).toMatch(/market\.locks$/);
    expect(existsSync(await partitionLocksRoot(market()))).toBe(true);
  });

  it("keeps the market folder free of locks while a writer holds one", async () => {
    await withMarketPartitionLock(fixture.ctx.dataDir, "spot", partition, async () => {
      expect(lockEntries()).toEqual([]);
    });
  });

  it("finds the same lock through a link to the market folder", async () => {
    const link = join(fixture.ctx.dataDir, "linked-market");
    symlinkSync(market(), link);
    expect(await partitionLocksRoot(link)).toBe(await partitionLocksRoot(market()));
  });

  it("runs a nested call directly and lets a later caller in after release", async () => {
    const lock = <T>(operation: () => Promise<T>) =>
      withMarketPartitionLock(fixture.ctx.dataDir, "spot", partition, operation);
    const order: string[] = [];
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const first = lock(async () => {
      order.push("first");
      await lock(async () => void order.push("nested"));
      open();
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push("first done");
    });
    await gate;
    await lock(async () => void order.push("second"));
    await first;
    expect(order).toEqual(["first", "nested", "first done", "second"]);
  });
});

describe("MarketIngestor", () => {
  const provider = (rows: Record<string, BarRow[]>): MarketDataProvider => ({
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
    fetchBars: async ({ ticker }) => rows[ticker] ?? [],
    fetchOptionSnapshot: async () => ({
      contracts: [],
      underlying_price: 0,
      underlying_ticker: "",
    }),
  });

  it("finishes the other tickers of a refresh, then fails with the refusal", async () => {
    const stores = createMarketStores(fixture.ctx);
    // Hourly bars are stored for SPX, so a short minute download may not touch them.
    await stores.spot.writeBars("SPX", DATE, bars("SPX", 0, 6, 100, 60));
    const ingestor = new MarketIngestor({
      stores,
      dataRoot: fixture.ctx.dataDir,
      providerFactory: () =>
        provider({ SPX: bars("SPX", 0, 5, 200), QQQ: bars("QQQ", 0, 390, 300) }),
    });
    const result = await ingestor.refresh({
      asOf: DATE,
      spotTickers: ["SPX", "QQQ"],
      computeVixContext: false,
    });
    expect(result.status).toBe("error");
    expect(result.errors).toEqual([expect.stringMatching(/spot SPX: Stored data kept/)]);
    expect(result.perOperation.spot.map((r) => [r.status, r.rowsWritten])).toEqual([
      ["error", 0],
      ["ok", 390],
    ]);
    expect((await stores.spot.readBars("SPX", DATE, DATE)).map((b) => b.close)).toEqual(
      Array(6).fill(100),
    );
    expect(await stores.spot.readBars("QQQ", DATE, DATE)).toHaveLength(390);
  });

  it("names an earlier refusal when a bulk quote download breaks off on a later day", async () => {
    const stores = createMarketStores(fixture.ctx);
    // Another source is stored, so one new minute without Greeks is refused.
    await stores.quote.writeQuotes("SPX", DATE, quotes(CALL, 0, 390, 10, THETA));
    const base = provider({});
    const ingestor = new MarketIngestor({
      stores,
      dataRoot: fixture.ctx.dataDir,
      providerFactory: () => ({
        ...base,
        capabilities: () => ({ ...base.capabilities(), bulkByRoot: true }),
        fetchBulkQuotes: async function* ({ date }) {
          if (date !== DATE) throw new Error("stream broke off");
          yield [{ ticker: CALL, timestamp: `${DATE} ${minuteAt(5)}`, bid: 20, ask: 21 }];
        },
      }),
    });
    await expect(
      ingestor.ingestQuotes({ underlyings: ["SPX"], from: DATE, to: "2025-01-08" }),
    ).rejects.toThrow(/stream broke off; refused before that: Stored data kept/);
  });

  it("reports a daily fetch onto stored minute bars as an error", async () => {
    const stores = createMarketStores(fixture.ctx);
    await stores.spot.writeBars("SPX", DATE, bars("SPX", 0, 390, 100));
    const result = await new MarketIngestor({
      stores,
      dataRoot: fixture.ctx.dataDir,
      providerFactory: () => provider({ SPX: [{ ...bars("SPX", 0, 1, 500)[0], time: undefined }] }),
    }).ingestBars({ tickers: ["SPX"], from: DATE, to: DATE, skipEnrichment: true });
    expect(result).toMatchObject({
      status: "error",
      rowsWritten: 0,
      details: { reason: "stored_data_kept" },
    });
    expect(await stores.spot.readBars("SPX", DATE, DATE)).toHaveLength(390);
  });

  it("refuses to replace a spot day in DuckDB storage", async () => {
    const duckdb = await buildStoreFixture({ parquetMode: false });
    try {
      const result = await new MarketIngestor({
        stores: createMarketStores(duckdb.ctx),
        dataRoot: duckdb.ctx.dataDir,
      }).ingestFlatFile({
        filePath: "/unused.csv",
        datasetType: "spot_bars",
        selectSql: "SELECT 1",
        partition: { ticker: "SPX", date: DATE },
        replaceExisting: true,
      });
      expect(result).toMatchObject({ status: "error", rowsWritten: 0 });
      expect(result.error).toMatch(/needs Parquet storage/);
      expect(existsSync(join(duckdb.ctx.dataDir, "market", "spot"))).toBe(false);
    } finally {
      duckdb.cleanup();
    }
  });
});
