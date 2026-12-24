/**
 * A wrong or empty data folder is an error; "no rows" is only said about a
 * folder that holds market data. First imports still work.
 */
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MarketIngestor } from "../../../../src/market/ingestor/index.ts";
import { createMarketStores, type MarketStores } from "../../../../src/market/stores/index.ts";
import type { BarRow } from "../../../../src/market/stores/types.ts";
import { NoMarketDataError } from "../../../../src/market/stores/spot-store.ts";
import type { MarketDataProvider } from "../../../../src/utils/market-provider.ts";
import {
  buildStoreFixture,
  type FixtureHandle,
} from "../../../fixtures/market-stores/build-fixture.ts";
import { makeBars } from "../../../fixtures/market-stores/bars-fixture.ts";

const DATE = "2025-01-07";
const CALL = "SPXW250107C05000000";

let fixture: FixtureHandle;
let stores: MarketStores;

beforeEach(async () => {
  fixture = await buildStoreFixture({ parquetMode: true });
  stores = createMarketStores(fixture.ctx);
});
afterEach(() => fixture.cleanup());

const reads: Array<[string, () => Promise<unknown>]> = [
  ["spot bars", () => stores.spot.readBars("SPX", DATE, DATE)],
  ["daily bars", () => stores.spot.readDailyBars("SPX", DATE, DATE)],
  ["spot coverage", () => stores.spot.getCoverage("SPX", DATE, DATE)],
  ["quotes", () => stores.quote.readQuotes([CALL], DATE, DATE)],
  ["quote coverage", () => stores.quote.getCoverage("SPX", DATE, DATE)],
  [
    "quotes in bulk",
    () => stores.quote.readQuotesBulk(new Map([[DATE, new Set([CALL])]]), "09:30", "16:00"),
  ],
  [
    "a quote window",
    () =>
      stores.quote.readWindow({
        underlying: "SPX",
        date: DATE,
        timeStart: "09:30",
        timeEnd: "16:00",
        legEnvelopes: [{ contractType: "call", dteMin: 0, dteMax: 1 }],
      }),
  ],
];

describe.each(reads)("reading %s", (_name, read) => {
  it("fails on an empty market folder and names it", async () => {
    // Partition folders without a file, and files that are no market data, do not count.
    mkdirSync(join(fixture.ctx.dataDir, "market", "spot", "ticker=SPX", `date=${DATE}`), {
      recursive: true,
    });
    writeFileSync(join(fixture.ctx.dataDir, "market", "notes.txt"), "x");
    await expect(read()).rejects.toBeInstanceOf(NoMarketDataError);
    await expect(read()).rejects.toThrow(join(fixture.ctx.dataDir, "market"));
  });

  it("fails on a missing data folder", async () => {
    rmSync(fixture.ctx.dataDir, { recursive: true });
    await expect(read()).rejects.toThrow(/does not exist/);
  });

  it("finds nothing without an error when other market data is stored", async () => {
    await stores.spot.writeBars("QQQ", DATE, makeBars("QQQ", DATE));
    await expect(read()).resolves.toBeDefined();
  });
});

it("sees market data behind a linked folder", async () => {
  await stores.spot.writeBars("QQQ", DATE, makeBars("QQQ", DATE));
  const other = await buildStoreFixture({ parquetMode: true });
  try {
    symlinkSync(
      join(fixture.ctx.dataDir, "market", "spot"),
      join(other.ctx.dataDir, "market", "spot"),
    );
    await expect(createMarketStores(other.ctx).spot.readBars("SPX", DATE, DATE)).resolves.toEqual(
      [],
    );
  } finally {
    other.cleanup();
  }
});

describe("first import into an empty folder", () => {
  const minuteBars: BarRow[] = makeBars("SPX", DATE);
  const provider: MarketDataProvider = {
    name: "fake",
    capabilities: () => ({
      tradeBars: true,
      quotes: true,
      greeks: true,
      flatFiles: false,
      bulkByRoot: false,
      perTicker: true,
      minuteBars: true,
      dailyBars: true,
    }),
    fetchBars: async () => minuteBars,
    fetchOptionSnapshot: async () => ({
      contracts: [],
      underlying_price: 0,
      underlying_ticker: "",
    }),
    fetchQuotes: async () =>
      new Map([
        [
          `${DATE} 09:30`,
          { bid: 1, ask: 2, delta: 0.5, gamma: 0.1, theta: -0.1, vega: 0.2, iv: 0.2 },
        ],
      ]),
  };
  const ingestor = () =>
    new MarketIngestor({
      stores,
      dataRoot: fixture.ctx.dataDir,
      providerFactory: () => provider,
    });

  // The market folder itself does not exist yet on a new installation.
  beforeEach(() => rmSync(join(fixture.ctx.dataDir, "market"), { recursive: true }));

  it("works for bars, including their indicators", async () => {
    const result = await ingestor().ingestBars({
      tickers: ["SPX"],
      from: DATE,
      to: DATE,
      timespan: "1m",
    });
    expect(result).toMatchObject({ status: "ok", rowsWritten: minuteBars.length });
  });

  it("returns the price errors of a refresh that stored nothing", async () => {
    const result = await new MarketIngestor({
      stores,
      dataRoot: fixture.ctx.dataDir,
      providerFactory: () => ({ ...provider, fetchBars: async () => [] }),
    }).refresh({ asOf: DATE, spotTickers: ["VIX"] });
    expect(result.status).toBe("error");
    expect(result.errors).toEqual([
      expect.stringMatching(/^spot VIX: .*zero rows/),
      expect.stringMatching(/^vix context: No market data at all/),
    ]);
  });

  it("works for quotes", async () => {
    const result = await ingestor().ingestQuotes({ tickers: [CALL], from: DATE, to: DATE });
    expect(result).toMatchObject({ status: "ok", rowsWritten: 1 });
  });
});
