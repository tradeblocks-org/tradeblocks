/**
 * Integration tests for get_sharpe_inference: synthetic Option Omega trade
 * logs and daily logs are imported with import_csv, one block per strategy;
 * the tool's PSR / DSR must equal the lib function on the marked daily series
 * built by hand from the daily logs (fixed capital, every NYSE session,
 * excess over a baseline block). No real trading data is used.
 */
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, it, expect } from "@jest/globals";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { enumerateXnysSessionsV2, sharpeInference } from "@tradeblocks/lib";
import { closeConnection } from "../../src/test-exports.ts";
import { registerImportTools } from "../../src/tools/imports.ts";
import { registerSharpeInferenceTool } from "../../src/tools/blocks/sharpe-inference.ts";

type Result = {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text: string }>;
  isError?: boolean;
};
type Handler = (input: Record<string, unknown>) => Promise<Result>;

const AMOUNT = 100000;
const SESSIONS = enumerateXnysSessionsV2("2016-01-01", "2022-12-31").slice(0, 1500);
const TRIALS = [1, 10, 100, 140, 1000];
const HOLD = 45;

/** Seeded PRNG (mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded normal draws rescaled to an exact daily Sharpe (mean / sample sd). */
function seededSeries(n: number, seed: number, dailySharpe: number, sd = 0.01): number[] {
  const rand = mulberry32(seed);
  const z: number[] = [];
  while (z.length < n) {
    const u1 = Math.max(rand(), 1e-12);
    const u2 = rand();
    const r = Math.sqrt(-2 * Math.log(u1));
    z.push(r * Math.cos(2 * Math.PI * u2), r * Math.sin(2 * Math.PI * u2));
  }
  z.length = n;
  const m = z.reduce((s, v) => s + v, 0) / n;
  const s = Math.sqrt(z.reduce((acc, v) => acc + (v - m) ** 2, 0) / (n - 1));
  return z.map((v) => (dailySharpe + (v - m) / s) * sd);
}

const cents = (x: number) => Math.round(x * 100) / 100;

/** A trade as open and close index into SESSIONS with its P&L. */
type Leg = { open: number; close: number; pl: number };

/** One same-day trade per session. */
function sameDay(pl: number[]): Leg[] {
  return pl.map((p, i) => ({ open: i, close: i, pl: p }));
}

/** Back-to-back trades held HOLD sessions: each trade's P&L is the sum of its marked days. */
function held(marked: number[]): Leg[] {
  const legs: Leg[] = [];
  for (let i = 0; i < marked.length; i += HOLD) {
    const close = Math.min(i + HOLD, marked.length) - 1;
    legs.push({ open: i, close, pl: cents(marked.slice(i, close + 1).reduce((s, v) => s + v, 0)) });
  }
  return legs;
}

function tradeLog(arms: Record<string, Leg[]>): string {
  const rows = [
    "Date Opened,Time Opened,Date Closed,Time Closed,Legs,Premium,No. of Contracts,P/L,Strategy",
  ];
  for (const [name, legs] of Object.entries(arms)) {
    for (const l of legs) {
      rows.push(
        `${SESSIONS[l.open]},09:35:00,${SESSIONS[l.close]},15:45:00,1 Jan 1 4000 P STO 1.20,40,1,` +
          `${l.pl.toFixed(2)},${name}`,
      );
    }
  }
  return rows.join("\n") + "\n";
}

/** Option Omega daily log of a marked daily P/L series on SESSIONS, optionally without some rows. */
function dailyLog(marked: number[], skip: Set<string> = new Set()): string {
  const rows = ["Date,Net Liquidity,Current Funds,Withdrawn,Trading Funds,P/L,P/L %,Drawdown %"];
  let nl = AMOUNT;
  SESSIONS.forEach((d, i) => {
    nl += marked[i];
    if (skip.has(d)) return;
    rows.push(
      `${d},${nl.toFixed(2)},${nl.toFixed(2)},0.00,${nl.toFixed(2)},${marked[i].toFixed(2)},0.00,0.00`,
    );
  });
  return rows.join("\n") + "\n";
}

// The strategy's excess over its naive version is an overfit winner.
const naive = seededSeries(SESSIONS.length, 11, 0.02).map((r) => cents(r * AMOUNT));
const a1Excess = seededSeries(SESSIONS.length, 1, 0.05);
const a1 = naive.map((p, i) => cents(p + a1Excess[i] * AMOUNT));
// Noise without an edge.
const a2 = seededSeries(SESSIONS.length, 2, 0.003).map((r) => cents(r * AMOUNT));
// Trades held 45 sessions with a weak marked daily edge.
const longHeld = seededSeries(SESSIONS.length, 5, 0.03).map((r) => cents(r * AMOUNT));

async function withTools(
  run: (call: (name: string, args: Record<string, unknown>) => Promise<Result>) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tb-sharpe-inference-"));
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      handlers.set(name, handler);
    },
  } as McpServer;
  registerImportTools(server, root);
  registerSharpeInferenceTool(server, root);
  const importBlock = async (
    blockName: string,
    arms: Record<string, Leg[]>,
    marked: number[] | null,
    skip?: Set<string>,
  ) => {
    const csvPath = path.join(root, `${blockName}-trades.csv`);
    await fs.writeFile(csvPath, tradeLog(arms));
    let dailyLogPath: string | undefined;
    if (marked) {
      dailyLogPath = path.join(root, `${blockName}-daily.csv`);
      await fs.writeFile(dailyLogPath, dailyLog(marked, skip));
    }
    const imported = await handlers.get("import_csv")!({
      csvPath,
      blockName,
      ...(dailyLogPath ? { dailyLogPath } : {}),
    });
    expect(imported.isError).not.toBe(true);
  };
  try {
    await importBlock("A1", { WINNER: sameDay(a1) }, a1);
    await importBlock("NAIVE", { NAIVE: sameDay(naive) }, naive);
    await importBlock("A2", { NOISE: sameDay(a2) }, a2);
    await importBlock("LONG", { LONG: held(longHeld) }, longHeld);
    await importBlock("NOLOG", { NOLOG: sameDay(a2) }, null);
    await importBlock("BOTH", { WINNER: sameDay(a1), NAIVE: sameDay(naive) }, a1);
    await importBlock("GAP", { GAP: sameDay(a2) }, a2, new Set([SESSIONS[700]]));
    await run((name, args) => handlers.get(name)!(args));
  } finally {
    await closeConnection();
    await fs.rm(root, { recursive: true, force: true });
  }
}

const BASE = {
  capitalBasis: { mode: "fixed", amount: AMOUNT },
  grid: "xnys",
};

type Inference = {
  series: string;
  seriesSource: string;
  baselineBlockId: string | null;
  frequency: string;
  observations: number;
  mean: number;
  sharpe: number;
  psr: number;
  dsr: Record<string, number>;
  breakEvenTrials: number;
  minTrl: number | null;
  window: { from: string; through: string };
  windowSource: string;
};

const text = (r: Result) => r.content?.[0]?.text ?? "";

describe("get_sharpe_inference", () => {
  it("excess over the naive block equals the lib on the daily logs; PSR passes, DSR fails at N = 140", async () => {
    await withTools(async (call) => {
      const result = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "a1",
        strategy: "WINNER",
        baseline: { blockId: "naive", strategy: "naive" },
        trials: TRIALS,
      });
      expect(result.isError).not.toBe(true);
      const data = result.structuredContent as unknown as Inference;
      const expected = sharpeInference(
        a1.map((p, i) => p / AMOUNT - naive[i] / AMOUNT),
        { trials: TRIALS },
      );
      expect(data.series).toBe("excess");
      expect(data.seriesSource).toBe("dailyLog");
      expect(data.baselineBlockId).toBe("naive");
      expect(data.frequency).toBe("daily");
      expect(data.observations).toBe(1500);
      expect(data.sharpe).toBeCloseTo(expected.sharpe, 12);
      expect(data.psr).toBeCloseTo(expected.psr, 12);
      for (const n of TRIALS) expect(data.dsr[n]).toBeCloseTo(expected.dsr[n], 12);
      expect(data.breakEvenTrials).toBe(expected.breakEvenTrials);
      expect(data.minTrl).toBeCloseTo(expected.minTrl!, 9);
      expect(data.psr).toBeGreaterThanOrEqual(0.95);
      expect(data.dsr[140]).toBeLessThanOrEqual(0.95);
      expect(data.window).toEqual({ from: SESSIONS[0], through: SESSIONS[1499] });
      expect(data.windowSource).toBe("dailyLog");
      expect(text(result)).toMatch(/marked daily excess of "WINNER" over "naive"/);
    });
  });

  it("noise has a PSR below 0.95", async () => {
    await withTools(async (call) => {
      const result = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "a2",
        strategy: "NOISE",
        trials: TRIALS,
      });
      const data = result.structuredContent as unknown as Inference;
      expect(data.series).toBe("raw");
      expect(data.psr).toBeLessThan(0.95);
      expect(data.dsr[140]).toBeLessThan(0.95);
    });
  });

  it("trades held 45 sessions - the marked series is used, not the P&L spread over the days held", async () => {
    await withTools(async (call) => {
      const result = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "long",
        strategy: "LONG",
        trials: TRIALS,
      });
      expect(result.isError).not.toBe(true);
      const data = result.structuredContent as unknown as Inference;
      const expected = sharpeInference(
        longHeld.map((p) => p / AMOUNT),
        { trials: TRIALS },
      );
      expect(data.sharpe).toBeCloseTo(expected.sharpe, 12);
      expect(data.psr).toBeCloseTo(expected.psr, 12);
      expect(data.psr).toBeLessThan(0.95);
      // The P&L of the same trades spread evenly over the days held gives PSR = DSR = 1.
      const spread = held(longHeld).flatMap((l) => {
        const days = l.close - l.open + 1;
        return new Array<number>(days).fill(l.pl / days / AMOUNT);
      });
      const smoothed = sharpeInference(spread, { trials: TRIALS });
      expect(smoothed.psr).toBeGreaterThan(0.999);
      expect(smoothed.dsr[1000]).toBeGreaterThan(0.999);
    });
  });

  it("a coverage inside the daily log counts its sessions only", async () => {
    await withTools(async (call) => {
      const coverage = { from: SESSIONS[100], through: SESSIONS[1099] };
      const result = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "a2",
        strategy: "NOISE",
        coverage,
        trials: [1, 10, 100, 1000],
      });
      expect(result.isError).not.toBe(true);
      const data = result.structuredContent as unknown as Inference;
      const expected = sharpeInference(
        a2.slice(100, 1100).map((p) => p / AMOUNT),
        { trials: [1, 10, 100, 1000] },
      );
      expect(data.observations).toBe(1000);
      expect(data.windowSource).toBe("coverage");
      expect(data.mean).toBeCloseTo(expected.mean, 15);
      expect(data.sharpe).toBeCloseTo(expected.sharpe, 12);
    });
  });

  it("refuses what is not one strategy's marked daily equity, naming the next step", async () => {
    await withTools(async (call) => {
      const noLog = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "nolog",
        strategy: "NOLOG",
        trials: [1],
      });
      expect(noLog.isError).toBe(true);
      expect(text(noLog)).toMatch(/block "nolog" has no daily log.*import_csv with dailyLogPath/);

      const both = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "both",
        strategy: "WINNER",
        trials: [1],
      });
      expect(both.isError).toBe(true);
      expect(text(both)).toMatch(/holds 2 strategies .*whole book.*block of its own/);

      const gap = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "gap",
        strategy: "GAP",
        trials: [1],
      });
      expect(gap.isError).toBe(true);
      expect(text(gap)).toMatch(
        new RegExp(`no row for 1 NYSE session\\(s\\).*first ${SESSIONS[700]}.*Re-import`),
      );

      const wide = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "a2",
        strategy: "NOISE",
        coverage: { from: "2015-06-01", through: SESSIONS[1499] },
        trials: [1],
      });
      expect(wide.isError).toBe(true);
      expect(text(wide)).toMatch(/block "a2" has no row for \d+ NYSE session\(s\) in 2015-06-01/);

      const unknown = await call("get_sharpe_inference", {
        ...BASE,
        blockId: "a2",
        strategy: "nope",
        trials: [1],
      });
      expect(unknown.isError).toBe(true);
      expect(text(unknown)).toMatch(/No trades found for strategy "nope" in block "a2"/);
    });
  });
});
