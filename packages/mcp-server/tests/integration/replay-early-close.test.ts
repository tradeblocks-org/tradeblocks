/**
 * A replay never uses a price from after the market has closed (made-up data).
 */
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { handleReplayTrade } from "../../src/tools/replay.ts";
import { handleAnalyzeExitTriggers, handleDecomposeGreeks } from "../../src/tools/exit-analysis.ts";
import { handleBatchExitAnalysis } from "../../src/tools/batch-exit-analysis.ts";
import { handleGetGreeksAttribution } from "../../src/tools/greeks-attribution.ts";
import { createMarketStores, type MarketStores } from "../../src/market/stores/index.ts";
import { closedEarly, quotesUntilClose } from "../../src/utils/early-close.ts";
import { buildStoreFixture, type FixtureHandle } from "../fixtures/market-stores/build-fixture.ts";

const WED = "2025-11-26";
const SHORT = "2025-11-28"; // the Friday after Thanksgiving, closed at 13:00
const MON = "2025-12-01";
const EXPIRY = "2025-12-05";
const OCC = "SPXW251205C06800000";
const OTHER = "SPXW251205C06900000";

let fixture: FixtureHandle;
let stores: MarketStores;

const minutes = (from: string, to: string) => {
  const at = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  return Array.from({ length: at(to) - at(from) + 1 }, (_, i) => {
    const m = at(from) + i;
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  });
};

/** One day the way it is stored: 09:30 to 16:00, frozen at `frozen` after 13:00 when given. */
async function seedDay(date: string, start: number, frozen?: number) {
  await stores.quote.writeQuotes(
    "SPX",
    date,
    minutes("09:30", "16:00").flatMap((time, i) => {
      const mid = frozen !== undefined && time > "13:00" ? frozen : start + i * 0.01;
      const quote = { timestamp: `${date} ${time}`, bid: mid - 0.1, ask: mid + 0.1 };
      return [
        { occ_ticker: OCC, ...quote },
        { occ_ticker: OTHER, ...quote },
      ];
    }),
  );
}
const replay = (args: Record<string, unknown>) =>
  handleReplayTrade(
    {
      legs: [
        { ticker: "SPXW", strike: 6800, type: "C", expiry: EXPIRY, quantity: 1, entry_price: 20 },
      ],
      multiplier: 100,
      format: "full",
      close_at: "trade",
      ...args,
    } as Parameters<typeof handleReplayTrade>[0],
    fixture.ctx.dataDir,
    stores,
    fixture.ctx.conn,
  );
const daysOf = (path: { timestamp: string }[]) => {
  const last = new Map<string, string>();
  for (const { timestamp } of path) last.set(timestamp.slice(0, 10), timestamp.slice(11));
  return Object.fromEntries(last);
};

beforeEach(async () => {
  fixture = await buildStoreFixture({ parquetMode: true });
  stores = createMarketStores(fixture.ctx);
  await seedDay(WED, 20);
  await seedDay(SHORT, 24, 99);
  await seedDay(MON, 28);
});
afterEach(() => fixture.cleanup());

describe("replay_trade", () => {
  it("cuts only the short day of a trade held over several days", async () => {
    const result = await replay({ open_date: WED, close_date: MON });
    expect(daysOf(result.pnlPath)).toEqual({ [WED]: "16:00", [SHORT]: "13:00", [MON]: "16:00" });
    // The frozen 99 would have been the best price of the trade.
    expect(result.mfeTimestamp).toBe(`${MON} 16:00`);
    expect(result.earlyCloses).toEqual([SHORT]);
    expect(result.notes?.join(" ")).toMatch(/closed early on 2025-11-28, at 13:00 ET/);
  });

  it("gives an exit after the close no frozen price, and names the day and time", async () => {
    const result = await replay({ open_date: WED, close_date: SHORT, close_time: "15:45" });
    const last = result.pnlPath.at(-1)!;
    expect(last.timestamp).toBe(`${SHORT} 13:00`);
    expect(last.legPrices[0]).toBeCloseTo(26.1, 6);
    expect(result.totalPnl).toBeCloseTo(610, 6);
    expect(result.notes?.join(" ")).toMatch(
      /closed early on 2025-11-28.*so the exit at 15:45 has no price/,
    );
  });

  it("refuses an entry after the close of a one-day trade", async () => {
    await expect(
      replay({ open_date: SHORT, close_date: SHORT, open_time: "14:00" }),
    ).rejects.toThrow(/closed early on 2025-11-28.*the entry at 14:00 has no price/);
  });

  it("names an entry after the close when the path starts the next session", async () => {
    const result = await replay({ open_date: SHORT, close_date: MON, open_time: "14:00" });
    expect(result.pnlPath[0].timestamp.slice(0, 10)).toBe(MON);
    expect(result.earlyCloses).toEqual([SHORT]);
    expect(result.notes?.join(" ")).toMatch(/the entry at 14:00 has no price/);
  });

  it("leaves full days as they were", async () => {
    const result = await replay({ open_date: WED, close_date: WED, close_time: "15:45" });
    expect(result.pnlPath).toHaveLength(minutes("09:32", "15:45").length);
    expect(result).not.toHaveProperty("earlyCloses");
    expect(result.notes?.join(" ") ?? "").not.toMatch(/closed early/);
  });
});

describe("exit tools", () => {
  const legs = [
    {
      ticker: "SPXW",
      strike: 6800,
      type: "C" as const,
      expiry: EXPIRY,
      quantity: 1,
      entry_price: 20,
    },
  ];

  it("does not fire a clock exit after the early close", async () => {
    const run = (close_date: string) =>
      handleAnalyzeExitTriggers(
        {
          legs,
          open_date: SHORT,
          close_date,
          multiplier: 100,
          triggers: [{ type: "clockTimeExit", clockTime: "15:45" }],
        } as Parameters<typeof handleAnalyzeExitTriggers>[0],
        fixture.ctx.dataDir,
        stores,
        fixture.ctx.conn,
      );
    const sameDay = await run(SHORT);
    expect(sameDay.overall.firstToFire).toBeNull();
    expect(sameDay.earlyCloses).toEqual([SHORT]);
    const nextDay = await run(MON);
    expect(nextDay.overall.firstToFire?.firedAt).toBe(`${MON} 15:45`);
  });

  it("says that an actual exit after the early close has no price", async () => {
    const run = (actual_exit_timestamp: string, threshold = 100) =>
      handleAnalyzeExitTriggers(
        {
          legs,
          open_date: WED,
          close_date: SHORT,
          multiplier: 100,
          triggers: [{ type: "profitTarget", threshold }],
          actual_exit_timestamp,
        } as Parameters<typeof handleAnalyzeExitTriggers>[0],
        fixture.ctx.dataDir,
        stores,
        fixture.ctx.conn,
      );
    const late = await run(`${SHORT} 15:45`);
    expect(late.overall.actualExit?.timestamp).toBe(`${SHORT} 13:00`);
    expect(late.actualExitNote).toBe(
      `The actual exit at ${SHORT} 15:45 is after the early close and has no price. ` +
        `It is compared with the last price, at ${SHORT} 13:00.`,
    );
    expect((await run(`${SHORT} 15:45`, 50_000)).actualExitNote).toMatch(/has no price\.$/);
    for (const usual of [`${SHORT} 12:30`, `${WED} 15:45`]) {
      expect(await run(usual)).not.toHaveProperty("actualExitNote");
    }
  });

  /** Two one-day trades in block `b`: trade 0 on a full day, trade 1 on the short day. */
  async function seedTrades() {
    const { conn } = fixture.ctx;
    await conn.run("CREATE SCHEMA IF NOT EXISTS trades");
    await conn.run(`CREATE TABLE trades.trade_data (
      block_id VARCHAR, date_opened DATE, time_opened VARCHAR, strategy VARCHAR, legs VARCHAR,
      premium DOUBLE, num_contracts INTEGER, pl DOUBLE, date_closed DATE, time_closed VARCHAR,
      reason_for_close VARCHAR, margin_req DOUBLE, opening_commissions DOUBLE,
      closing_commissions DOUBLE, ticker VARCHAR)`);
    const legText = "1 Dec 5 6800 C BTO 20.0 | 1 Dec 5 6900 C STO 10.0";
    await conn.run(`INSERT INTO trades.trade_data
      (block_id, date_opened, time_opened, legs, premium, num_contracts, pl, date_closed, time_closed, ticker)
      VALUES ('b', '${WED}', '10:00:00', '${legText}', -2000, 1, 0, '${WED}', '15:00:00', 'SPX'),
             ('b', '${SHORT}', '10:00:00', '${legText}', -2000, 1, 0, '${SHORT}', '15:00:00', 'SPX')`);
  }

  it("names the day in the greeks tools", async () => {
    // Greeks need an underlying price.
    for (const date of [WED, SHORT]) {
      await stores.spot.writeBars(
        "SPX",
        date,
        minutes("09:30", "16:00").map((time) => ({
          ticker: "SPX",
          date,
          time,
          open: 6810,
          high: 6810,
          low: 6810,
          close: 6810,
        })),
      );
    }
    await seedTrades();
    const { conn, dataDir } = fixture.ctx;
    const decompose = (trade_index: number) =>
      handleDecomposeGreeks(
        { block_id: "b", trade_index, multiplier: 100, format: "full" },
        dataDir,
        stores,
        conn,
      );
    const short = await decompose(1);
    expect(short.earlyCloses).toEqual([SHORT]);
    expect(short.stepTimestamps?.at(-1)).toBe(`${SHORT} 13:00`);
    expect(await decompose(0)).not.toHaveProperty("earlyCloses");

    const attribute = (args: { mode: "summary" | "instance"; trade_index?: number }) =>
      handleGetGreeksAttribution(
        { block_id: "b", detailed: false, ...args },
        dataDir,
        stores,
        conn,
      );
    const all = await attribute({ mode: "summary" });
    expect(all).toMatchObject({
      trades_decomposed: 2,
      earlyCloses: [{ tradeIndex: 1, dates: [SHORT] }],
    });
    expect(await attribute({ mode: "instance", trade_index: 1 })).toMatchObject({
      earlyCloses: [SHORT],
    });
    expect(await attribute({ mode: "instance", trade_index: 0 })).not.toHaveProperty("earlyCloses");
  });

  it("lists the trades of a batch that were held on such a day", async () => {
    await seedTrades();
    const { conn, dataDir } = fixture.ctx;
    const result = await handleBatchExitAnalysis(
      {
        block_id: "b",
        candidate_policy: [{ type: "profitTarget", threshold: 5000 }],
        baseline_mode: "actual",
        multiplier: 100,
        format: "full",
        limit: 50,
      } as unknown as Parameters<typeof handleBatchExitAnalysis>[0],
      dataDir,
      stores,
      conn,
    );
    expect(result.skippedTrades ?? []).toEqual([]);
    expect(result.earlyCloses).toEqual([{ tradeIndex: 1, dates: [SHORT] }]);
    expect(result.summary).toMatch(/1 trade\(s\) were held on a day the market closed early/);
  });
});

describe("calendar", () => {
  it("knows early closes before 2022 and refuses days it does not cover", () => {
    expect([closedEarly("2019-11-29"), closedEarly(SHORT), closedEarly(WED)]).toEqual([
      true,
      true,
      false,
    ]);
    const row = { occ_ticker: OCC, timestamp: "2031-01-02 10:00", bid: 1, ask: 2 };
    expect(() => quotesUntilClose([row])).toThrow(/calendar does not cover 2031-01-02/);
  });
});
