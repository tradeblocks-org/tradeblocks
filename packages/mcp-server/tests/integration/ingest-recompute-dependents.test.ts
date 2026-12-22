/**
 * A day whose price is added or replaced by a download must refresh every later
 * day that reads it, in the same run. Before this, only the downloaded day was
 * recomputed, so the next session kept the old prior close.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";

import { closeConnection, createMarketStores } from "../../src/test-exports.ts";
import { MarketIngestor } from "../../src/market/ingestor/index.ts";
import type { MarketStores } from "../../src/market/stores/index.ts";
import type { BarRow, MarketDataProvider } from "../../src/utils/market-provider.ts";
import { isXnysSessionDate } from "../../src/market/provenance/xnys-session-calendar.ts";
import {
  ENRICHMENT_LOOKBACK_CALENDAR_DAYS,
  enrichmentLookbackStart,
} from "../../src/utils/market-enricher.ts";
import { lastDependentDate } from "../../src/utils/enrichment-recompute.ts";
import { buildStoreFixture, type FixtureHandle } from "../fixtures/market-stores/build-fixture.ts";

const FROM = "2026-01-05";
const TO = "2026-04-10";
const CHANGED = "2026-02-10";
const NEXT = "2026-02-11";

function sessions(from: string, to: string): string[] {
  const out: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  while (cursor.toISOString().slice(0, 10) <= to) {
    const date = cursor.toISOString().slice(0, 10);
    if (isXnysSessionDate(date)) out.push(date);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

function bar(ticker: string, date: string, close: number): BarRow {
  return {
    ticker,
    date,
    time: "09:30",
    open: close - 2,
    high: close + 9,
    low: close - 11,
    close,
    volume: 0,
  };
}

describe.each([
  { mode: "duckdb", parquetMode: false },
  { mode: "parquet", parquetMode: true },
])("downloads recompute dependent sessions ($mode backend)", ({ parquetMode }) => {
  let fixture: FixtureHandle;
  let stores: MarketStores;
  let ingestor: MarketIngestor;
  let prices: Map<string, BarRow>;
  let computed: string[];
  let contexts: string[];
  let duringContext: (() => Promise<void>) | null;

  const key = (ticker: string, date: string) => `${ticker} ${date}`;
  const setClose = (ticker: string, date: string, close: number) =>
    prices.set(key(ticker, date), bar(ticker, date, close));
  const rows = (ticker = "SPX") => stores.enriched.read({ ticker, from: FROM, to: TO });
  const row = async (date: string, ticker = "SPX") =>
    (await rows(ticker)).find((r) => String(r.date) === date)!;

  beforeEach(async () => {
    await closeConnection();
    fixture = await buildStoreFixture({ parquetMode });
    stores = createMarketStores(fixture.ctx);
    prices = new Map();
    for (const [ticker, base] of Object.entries({ SPX: 6000, VIX: 40, VIX9D: 38, VIX3M: 42 })) {
      sessions(FROM, TO).forEach((date, i) => setClose(ticker, date, base + Math.sin(i) * 12));
    }
    const provider = {
      name: "fake",
      capabilities: () => ({ tradeBars: true, minuteBars: true, dailyBars: true }),
      fetchBars: async ({ ticker, from, to }: { ticker: string; from: string; to: string }) =>
        [...prices.values()].filter((b) => b.ticker === ticker && b.date >= from && b.date <= to),
      fetchContractList: async () => {
        throw new Error("chain unavailable");
      },
    } as unknown as MarketDataProvider;
    // The canonical store is frozen, so record its calls from a wrapper.
    computed = [];
    contexts = [];
    duringContext = null;
    const { enriched } = stores;
    const recording = {
      compute: async (ticker: string, from: string, to: string) => {
        computed.push(`${ticker} ${from}..${to}`);
        await enriched.compute(ticker, from, to);
      },
      computeContext: async (from: string, to: string) => {
        contexts.push(`${from}..${to}`);
        await duringContext?.();
        await enriched.computeContext(from, to);
      },
    };
    ingestor = new MarketIngestor({
      stores: { ...stores, enriched: recording } as unknown as MarketStores,
      dataRoot: fixture.ctx.dataDir,
      providerFactory: () => provider,
    });
    await ingestor.ingestBars({ tickers: ["SPX", "VIX", "VIX9D", "VIX3M"], from: FROM, to: TO });
    await stores.enriched.computeContext(FROM, TO);

    computed.length = 0;
    contexts.length = 0;
  });

  afterEach(async () => {
    await closeConnection();
    fixture.cleanup();
  });

  it("leaves nothing stale after an old day's price is replaced", async () => {
    setClose("SPX", CHANGED, 6400);
    await ingestor.ingestBars({ tickers: ["SPX"], from: CHANGED, to: CHANGED });

    expect(Number((await row(NEXT)).Prior_Close)).toBe(6400);
    const after = await rows();
    await stores.enriched.compute("SPX", FROM, TO);
    expect(after).toEqual(await rows());
    // SPX sets the context's trend, so the context follows it.
    expect(contexts).toEqual([`${CHANGED}..${TO}`]);
  });

  it("does the same when a missing day is filled in later", async () => {
    const day = "2026-04-13";
    setClose("SPX", "2026-04-14", 6100);
    await ingestor.ingestBars({ tickers: ["SPX"], from: "2026-04-14", to: "2026-04-14" });
    setClose("SPX", day, 6200);
    await ingestor.ingestBars({ tickers: ["SPX"], from: day, to: day });
    const [next] = await stores.enriched.read({
      ticker: "SPX",
      from: "2026-04-14",
      to: "2026-04-14",
    });
    expect(Number(next.Prior_Close)).toBe(6200);
  });

  it("costs nothing extra for the newest day or an unchanged price", async () => {
    setClose("SPX", TO, 6300);
    await ingestor.ingestBars({ tickers: ["SPX"], from: TO, to: TO });
    await ingestor.ingestBars({ tickers: ["SPX"], from: CHANGED, to: CHANGED });
    expect(computed).toEqual([`SPX ${TO}..${TO}`, `SPX ${CHANGED}..${CHANGED}`]);
    expect(contexts).toEqual([]);
  });

  it("recomputes once for a run over many days", async () => {
    ingestor.deferRecompute();
    for (const date of ["2026-02-10", "2026-02-11", "2026-02-12"]) {
      setClose("SPX", date, 6400);
      await ingestor.ingestBars({ tickers: ["SPX"], from: date, to: date });
    }
    expect(computed).toHaveLength(3);
    expect(await ingestor.recomputeDeferred()).toEqual([{ ticker: "SPX", from: CHANGED, to: TO }]);
    expect(computed).toHaveLength(4);
    expect(await ingestor.recomputeDeferred()).toEqual([]);
  });

  it("still recomputes when a later step of the refresh fails", async () => {
    setClose("VIX", CHANGED, 55);
    await expect(
      ingestor.refresh({
        asOf: CHANGED,
        spotTickers: ["VIX"],
        chainUnderlyings: ["SPX"],
        computeVixContext: true,
      }),
    ).rejects.toThrow("chain unavailable");
    expect(Number((await row(NEXT, "VIX")).Prior_Close)).toBe(55);
    expect(contexts).toEqual([`${CHANGED}..${TO}`]);
  });

  it("keeps the change of a call that starts while another recomputes", async () => {
    // The first call is recomputing when the second one writes, on one ingestor.
    let second: Promise<unknown> | null = null;
    duringContext = async () => {
      duringContext = null;
      setClose("VIX", CHANGED, 55);
      second = ingestor.ingestBars({ tickers: ["VIX"], from: CHANGED, to: CHANGED });
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    setClose("SPX", CHANGED, 6400);
    await ingestor.ingestBars({ tickers: ["SPX"], from: CHANGED, to: CHANGED });
    await second;
    expect(Number((await row(NEXT)).Prior_Close)).toBe(6400);
    expect(Number((await row(NEXT, "VIX")).Prior_Close)).toBe(55);
  });

  it("leaves nothing stale after overlapping calls for one ticker", async () => {
    const days = ["2026-03-10", CHANGED, "2026-01-21"];
    for (const [i, day] of days.entries()) setClose("SPX", day, 6400 + i * 50);
    await Promise.all(
      days.map((day) => ingestor.ingestBars({ tickers: ["SPX"], from: day, to: day })),
    );
    const after = await rows();
    await stores.enriched.compute("SPX", FROM, TO);
    expect(after).toEqual(await rows());
  });

  it("reports both errors when the recompute fails too", async () => {
    duringContext = async () => {
      throw new Error("disk full");
    };
    setClose("VIX", CHANGED, 55);
    await expect(
      ingestor.refresh({ asOf: CHANGED, spotTickers: ["VIX"], chainUnderlyings: ["SPX"] }),
    ).rejects.toThrow(/chain unavailable; later sessions were not recomputed: disk full/);
  });

  it("does nothing when the caller skips enrichment", async () => {
    setClose("SPX", CHANGED, 6400);
    await ingestor.ingestBars({
      tickers: ["SPX"],
      from: CHANGED,
      to: CHANGED,
      skipEnrichment: true,
    });
    expect(computed).toEqual([]);
  });
});

describe("history length", () => {
  it("covers the year of sessions the VIX rank columns read", () => {
    expect(ENRICHMENT_LOOKBACK_CALENDAR_DAYS).toBeGreaterThan(366);
  });

  it("reaches forward at least as far as a session reads back", () => {
    const reach = lastDependentDate(CHANGED);
    expect(enrichmentLookbackStart(reach) > CHANGED).toBe(true);
  });
});
