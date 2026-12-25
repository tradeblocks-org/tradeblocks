/**
 * Integration tests for get_benchmark_alpha: a synthetic Option Omega trade
 * log and daily log (imported with import_csv) whose marked daily returns are
 * 0.4 beta of a synthetic SPX plus a known alpha, against daily bars written
 * to an in-memory market store. No real trading or market data is used.
 */
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, it, expect, afterEach, beforeEach } from "@jest/globals";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  benchmarkAlpha,
  enumerateXnysSessionsV2,
  resolveTreasuryRateByKey,
} from "@tradeblocks/lib";
import { closeConnection, createMarketStores } from "../../src/test-exports.ts";
import { registerImportTools } from "../../src/tools/imports.ts";
import { registerBenchmarkAlphaTool } from "../../src/tools/benchmark-alpha.ts";
import { buildStoreFixture, type FixtureHandle } from "../fixtures/market-stores/build-fixture.ts";
import type { MarketStores } from "../../src/market/stores/index.ts";

type Result = {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text: string }>;
  isError?: boolean;
};
type Handler = (input: Record<string, unknown>) => Promise<Result>;

const AMOUNT = 100000;
// One session before the record for the first underlying return.
const ALL = enumerateXnysSessionsV2("2019-01-01", "2020-12-31").slice(0, 301);
const SESSIONS = ALL.slice(1);
const cents = (x: number) => Math.round(x * 100) / 100;

const underlyingReturn = SESSIONS.map(
  (_, i) => 0.0003 + 0.009 * Math.sin(i * 0.9) + 0.004 * Math.cos(i * 2.1),
);
const closes = [3000];
for (const r of underlyingReturn) closes.push(closes[closes.length - 1] * (1 + r));
const rf = SESSIONS.map((d) => resolveTreasuryRateByKey(d).annualRateBasisPoints / 100 / 100 / 252);
const strategyPl = SESSIONS.map((_, i) =>
  cents(
    AMOUNT * (rf[i] + 0.4 * (underlyingReturn[i] - rf[i]) + 0.0002 + 0.002 * Math.sin(i * 0.37)),
  ),
);

const HOLD = 20;

/** Trades as open and close index into SESSIONS: same-day, or back-to-back holds of HOLD sessions. */
function legs(held: boolean): { open: number; close: number; pl: number }[] {
  if (!held) return strategyPl.map((pl, i) => ({ open: i, close: i, pl }));
  const out: { open: number; close: number; pl: number }[] = [];
  for (let i = 0; i < SESSIONS.length; i += HOLD) {
    const close = Math.min(i + HOLD, SESSIONS.length) - 1;
    out.push({
      open: i,
      close,
      pl: cents(strategyPl.slice(i, close + 1).reduce((a, b) => a + b, 0)),
    });
  }
  return out;
}

function tradeLog(name: string, held: boolean): string {
  const rows = [
    "Date Opened,Time Opened,Date Closed,Time Closed,Legs,Premium,No. of Contracts,P/L,Strategy",
  ];
  for (const l of legs(held)) {
    rows.push(
      `${SESSIONS[l.open]},09:35:00,${SESSIONS[l.close]},15:45:00,1 Jan 1 4000 P STO 1.20,40,1,` +
        `${l.pl.toFixed(2)},${name}`,
    );
  }
  return rows.join("\n") + "\n";
}

/** Option Omega daily log of the marked daily P/L. */
function dailyLog(): string {
  const rows = ["Date,Net Liquidity,Current Funds,Withdrawn,Trading Funds,P/L,P/L %,Drawdown %"];
  let nl = AMOUNT;
  SESSIONS.forEach((d, i) => {
    nl += strategyPl[i];
    rows.push(
      `${d},${nl.toFixed(2)},${nl.toFixed(2)},0.00,${nl.toFixed(2)},${strategyPl[i].toFixed(2)},0.00,0.00`,
    );
  });
  return rows.join("\n") + "\n";
}

describe("get_benchmark_alpha", () => {
  let fixture: FixtureHandle;
  let stores: MarketStores;
  let call: (name: string, args: Record<string, unknown>) => Promise<Result>;

  async function setup(skipBar?: string) {
    await closeConnection();
    fixture = await buildStoreFixture({ parquetMode: false });
    stores = createMarketStores(fixture.ctx);
    for (let i = 0; i < ALL.length; i++) {
      if (ALL[i] === skipBar) continue;
      const c = closes[i];
      await stores.spot.writeBars("SPX", ALL[i], [
        {
          date: ALL[i],
          time: "15:59",
          open: c,
          high: c,
          low: c,
          close: c,
          volume: 0,
          ticker: "SPX",
        },
      ]);
    }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tb-benchmark-alpha-"));
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _config: unknown, handler: Handler) {
        handlers.set(name, handler);
      },
    } as McpServer;
    registerImportTools(server, root);
    registerBenchmarkAlphaTool(server, root, stores);
    const dailyLogPath = path.join(root, "daily.csv");
    await fs.writeFile(dailyLogPath, dailyLog());
    for (const [blockName, held, withLog] of [
      ["BA", false, true],
      ["HELD", true, true],
      ["NOLOG", false, false],
    ] as const) {
      const csvPath = path.join(root, `${blockName}.csv`);
      await fs.writeFile(csvPath, tradeLog(blockName === "BA" ? "BETA4" : blockName, held));
      const imported = await handlers.get("import_csv")!({
        csvPath,
        blockName,
        ...(withLog ? { dailyLogPath } : {}),
      });
      expect(imported.isError).not.toBe(true);
    }
    call = (name, args) => handlers.get(name)!(args);
    return root;
  }

  let root: string;
  beforeEach(() => {
    root = "";
  });
  afterEach(async () => {
    await closeConnection();
    fixture?.cleanup();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  const ARGS = {
    blockId: "ba",
    strategy: "BETA4",
    benchmark: { ticker: "SPX" },
    riskFree: "DTB3",
    hac: {},
    capitalBasis: { mode: "fixed", amount: AMOUNT },
  };

  it("recovers beta 0.4 and equals the lib on the hand-built series", async () => {
    root = await setup();
    const result = await call("get_benchmark_alpha", ARGS);
    expect(result.isError).not.toBe(true);
    const data = result.structuredContent as unknown as {
      observations: number;
      beta: { estimate: number };
      alpha: { estimate: number; se: number };
      lags: number;
      weights: { tbill: number };
      alphaUsdPerDay: number;
      benchmark: { ticker: string; riskFree: string };
      seriesSource: string;
    };
    const expected = benchmarkAlpha({
      strategy: strategyPl.map((p) => p / AMOUNT),
      underlying: underlyingReturn,
      riskFree: rf,
    });
    expect(data.observations).toBe(300);
    expect(data.beta.estimate).toBeCloseTo(0.4, 2);
    expect(data.beta.estimate).toBeCloseTo(expected.beta.estimate, 9);
    expect(data.alpha.estimate).toBeCloseTo(expected.alpha.estimate, 12);
    expect(data.alpha.se).toBeCloseTo(expected.alpha.se, 12);
    expect(data.lags).toBe(expected.lags);
    expect(data.weights.tbill).toBeCloseTo(1 - expected.beta.estimate, 9);
    expect(data.alphaUsdPerDay).toBeCloseTo(expected.alpha.estimate * AMOUNT, 6);
    expect(data.benchmark).toEqual({ ticker: "SPX", riskFree: "DTB3" });
    expect(data.seriesSource).toBe("dailyLog");
    expect(result.content?.[0]?.text).toMatch(/T-bills \(DTB3\)/);
  });

  it("trades held 20 sessions - beta from the marked series, not from the P&L spread over the days held", async () => {
    root = await setup();
    const result = await call("get_benchmark_alpha", {
      ...ARGS,
      blockId: "held",
      strategy: "HELD",
    });
    expect(result.isError).not.toBe(true);
    const data = result.structuredContent as unknown as {
      seriesSource: string;
      beta: { estimate: number };
    };
    expect(data.seriesSource).toBe("dailyLog");
    expect(data.beta.estimate).toBeCloseTo(0.4, 2);
    // The P&L of the same trades spread evenly over the days held loses the daily co-movement.
    const spread = legs(true).flatMap((l) => {
      const days = l.close - l.open + 1;
      return new Array<number>(days).fill(l.pl / days / AMOUNT);
    });
    const smoothed = benchmarkAlpha({
      strategy: spread,
      underlying: underlyingReturn,
      riskFree: rf,
    });
    expect(Math.abs(smoothed.beta.estimate - 0.4)).toBeGreaterThan(0.3);
  });

  it("refuses a block without a daily log, naming the next step", async () => {
    root = await setup();
    const result = await call("get_benchmark_alpha", {
      ...ARGS,
      blockId: "nolog",
      strategy: "NOLOG",
    });
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toMatch(/has no daily log.*import_csv with dailyLogPath/);
  });

  it("refuses a day without an underlying bar, naming it", async () => {
    root = await setup(SESSIONS[120]);
    const result = await call("get_benchmark_alpha", ARGS);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain(SESSIONS[120]);
    expect(result.content?.[0]?.text).toMatch(/Import SPX daily bars/);
  });

  it("refuses a first day whose previous session has no bar instead of using an older close", async () => {
    root = await setup(SESSIONS[119]);
    const result = await call("get_benchmark_alpha", {
      ...ARGS,
      coverage: { from: SESSIONS[120], through: SESSIONS[299] },
    });
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain(
      `${SESSIONS[120]} (no close of the session before)`,
    );
  });
});
