/**
 * Coverage check on early-close days. Shape of a stored half day: underlying
 * minute bars from 09:30 to 13:00, option quotes from 09:30 to 16:00.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DuckDBInstance } from "@duckdb/node-api";
import { MarketIngestor } from "../../../../src/market/ingestor/index.ts";
import { createMarketStores } from "../../../../src/market/stores/index.ts";
import { ensureMarketDataTables } from "../../../../src/db/market-schemas.ts";
import { TickerRegistry } from "../../../../src/market/tickers/registry.ts";
import type { MarketDataProvider } from "../../../../src/utils/market-provider.ts";

const HALF_DAY = "2024-11-29";
const FULL_DAY = "2024-11-22";
const CONTRACTS = ["SPY241206C00600000", "SPY241206P00600000"];

const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
/** Every minute from `from` to `to`, both included. */
function minutes(from: string, to: string): string[] {
  const at = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  return Array.from({ length: at(to) - at(from) + 1 }, (_, i) => clock(at(from) + i));
}

interface Day {
  date?: string;
  spot?: string[];
  quotes?: string[];
  /** Minutes whose quote has no price, so no greeks can be computed. */
  unpriced?: (time: string, index: number) => boolean;
  /** Quoted contracts that the chain does not list. */
  unlisted?: Record<string, string[]>;
}

describe.each(["by underlying", "by ticker"] as const)("half-day coverage, %s", (path) => {
  let dataDir: string;
  let instance: DuckDBInstance;
  let conn: Awaited<ReturnType<DuckDBInstance["connect"]>>;

  beforeEach(async () => {
    dataDir = join(tmpdir(), `half-day-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dataDir, { recursive: true });
    instance = await DuckDBInstance.create(":memory:");
    conn = await instance.connect();
    await conn.run(`ATTACH ':memory:' AS market`);
    await ensureMarketDataTables(conn);
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    instance.closeSync();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function ingest(day: Day) {
    const date = day.date ?? HALF_DAY;
    const spot = day.spot ?? minutes("09:30", "13:00");
    const quoted = day.quotes ?? minutes("09:30", "16:00");
    const timesOf = new Map<string, string[]>([
      ...CONTRACTS.map((ticker) => [ticker, quoted] as [string, string[]]),
      ...Object.entries(day.unlisted ?? {}),
    ]);
    const quote = (time: string, index: number) =>
      day.unpriced?.(time, index) ? { bid: 0, ask: 0 } : { bid: 10, ask: 10.5 };

    const stores = createMarketStores({
      conn,
      dataDir,
      parquetMode: false,
      tickers: new TickerRegistry([{ underlying: "SPY", roots: ["SPY"] }]),
    });
    jest.spyOn(stores.spot, "readBars").mockResolvedValue(
      spot.map((time) => ({
        ticker: "SPY",
        date,
        time,
        open: 600,
        high: 600,
        low: 600,
        close: 600,
        volume: 0,
      })),
    );
    jest.spyOn(stores.chain, "readChain").mockResolvedValue(
      CONTRACTS.map((ticker) => ({
        underlying: "SPY",
        date,
        ticker,
        contract_type: ticker.includes("C006") ? ("call" as const) : ("put" as const),
        strike: 600,
        expiration: "2024-12-06",
        dte: 7,
        exercise_style: "american" as const,
      })),
    );

    const provider: MarketDataProvider = {
      name: "shape",
      capabilities: () => ({
        tradeBars: false,
        quotes: true,
        greeks: false,
        flatFiles: false,
        bulkByRoot: path === "by underlying",
        perTicker: path === "by ticker",
        minuteBars: false,
        dailyBars: false,
      }),
      fetchBars: async () => [],
      fetchOptionSnapshot: async () => ({ contracts: [] }),
      fetchBulkQuotes: async function* () {
        yield [...timesOf].flatMap(([ticker, times]) =>
          times.map((time, i) => ({ ticker, timestamp: `${date} ${time}`, ...quote(time, i) })),
        );
      },
      fetchQuotes: async (ticker) =>
        new Map((timesOf.get(ticker) ?? []).map((time, i) => [`${date} ${time}`, quote(time, i)])),
    };
    const ingestor = new MarketIngestor({
      stores,
      dataRoot: dataDir,
      providerFactory: () => provider,
    });
    const result = await ingestor.ingestQuotes({
      ...(path === "by underlying" ? { underlyings: ["SPY"] } : { tickers: [...timesOf.keys()] }),
      from: date,
      to: date,
    });
    const stored = async () =>
      (await stores.quote.readQuotes([CONTRACTS[0]], date, date)).get(CONTRACTS[0]) ?? [];
    return { result, stored, reasons: (result.skipped ?? []).map((entry) => entry.reason) };
  }

  // 36 of the 211 rows up to the close have no price. Counting the 180 rows
  // after the close as missing gives 180 / 355 = 0.507, over the limit.
  const sixthUnpriced = (_time: string, index: number) => index % 6 === 0;

  it("stores a complete half day with 17% of pre-close rows uncomputable", async () => {
    const { result, stored, reasons } = await ingest({ unpriced: sixthUnpriced });
    expect(reasons).toEqual([]);
    expect(result.rowsWritten).toBe(391 * CONTRACTS.length);

    // The store itself drops 0 / 0 quotes, so compare the priced minutes.
    const kept = minutes("09:30", "16:00").filter((time, i) => !sixthUnpriced(time, i));
    const rows = await stored();
    expect(rows.map((row) => row.timestamp.slice(11, 16))).toEqual(kept);
    const late = rows.filter((row) => row.timestamp.slice(11, 16) > "13:00");
    expect(late).toHaveLength(kept.filter((time) => time > "13:00").length);
    expect(late.every((row) => row.delta == null && row.iv == null)).toBe(true);
    expect(rows[0].delta).not.toBeNull();
  });

  it("computes greeks after the close wherever the underlying has a bar", async () => {
    const { stored, reasons } = await ingest({ spot: minutes("09:30", "13:03") });
    expect(reasons).toEqual([]);
    const priced = (await stored()).filter((row) => row.delta != null);
    expect(priced.at(-1)?.timestamp.slice(11, 16)).toBe("13:03");
  });

  it("allows exactly half of the pre-close rows to be missing", async () => {
    const { reasons } = await ingest({
      spot: ["12:59"],
      quotes: ["12:59", "13:00", "13:01", "13:02"],
    });
    expect(reasons).toEqual([]);
  });

  it("refuses more than half missing before the close, counting the 13:00 row", async () => {
    const { result, reasons } = await ingest({
      spot: ["12:58"],
      quotes: ["12:58", "12:59", "13:00", "13:01", "13:02"],
    });
    expect(new Set(reasons)).toEqual(new Set(["coverage_gap"]));
    expect(result.skipped![0].resolveRatio).toBeCloseTo(2 / 3);
    expect(result.rowsWritten).toBe(0);
  });

  it("is not moved by after-close rows that never reached the price lookup", async () => {
    const { result } = await ingest({
      spot: ["12:58"],
      quotes: ["12:58", "12:59", "13:00"],
      unlisted: { SPY241206C00610000: minutes("13:01", "16:00") },
    });
    const gaps = result.skipped!.filter((entry) => entry.reason === "coverage_gap");
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps[0].resolveRatio).toBeCloseTo(2 / 3);
  });

  it("refuses a half day with no underlying prices at all", async () => {
    const { result, reasons } = await ingest({ spot: [] });
    expect(new Set(reasons)).toEqual(new Set(["coverage_gap"]));
    expect(result.rowsWritten).toBe(0);
  });

  it("stores a batch that only holds after-close rows", async () => {
    const { result, reasons } = await ingest({ spot: [], quotes: minutes("13:01", "13:05") });
    expect(reasons).toEqual([]);
    expect(result.rowsWritten).toBe(5 * CONTRACTS.length);
  });

  it("still refuses a full day whose prices stop at 13:00", async () => {
    const { result, reasons } = await ingest({ date: FULL_DAY, unpriced: sixthUnpriced });
    expect(new Set(reasons)).toEqual(new Set(["coverage_gap"]));
    expect(result.skipped![0].resolveRatio).toBeCloseTo(180 / 355);
    expect(result.rowsWritten).toBe(0);
  });

  it("treats a date the calendar does not cover as a full day", async () => {
    const { reasons } = await ingest({ date: "2012-11-23", unpriced: sixthUnpriced });
    expect(new Set(reasons)).toEqual(new Set(["coverage_gap"]));
  });
});
