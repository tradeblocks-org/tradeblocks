/**
 * Sharpe Inference Tool
 *
 * get_sharpe_inference: PSR, DSR at given trial counts, expected maximum
 * Sharpe, break-even trial count and MinTRL of a strategy's daily returns on a
 * fixed capital basis, or of its daily excess over a baseline strategy. The
 * daily series is the block's marked daily equity (the Option Omega daily log,
 * P/L column), one block per strategy; every NYSE session in the window must
 * have a row. Trade P&L spread over the days held is never used: for a trade
 * held for weeks it smooths the series and overstates PSR and DSR.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  enumerateXnysSessionsV2,
  formatDateKey,
  sharpeInference,
  type DailyLogEntry,
} from "@tradeblocks/lib";
import { loadBlock, type LoadedBlock } from "../../utils/block-loader.ts";
import { createToolOutput } from "../../utils/output-formatter.ts";
import { withSyncedBlock } from "../middleware/sync-middleware.ts";
import type { DayWindow } from "./paired-comparison.ts";

export const MARKED_SERIES_METHODOLOGY =
  "Daily series: the block's marked daily equity, i.e. the P/L column of its daily log " +
  "(Option Omega daily log, imported with import_csv dailyLogPath), one block per strategy; " +
  "a block with more than one strategy is refused (its daily log is the whole book). Grid = " +
  "every NYSE session 2013-2030 in the window; a session without a daily-log row, or a row " +
  "without P/L, is refused, never filled. Window = coverage when given, else the daily log's " +
  "first to last date (with a baseline: the later first to the earlier last date). Return = " +
  "daily P/L / capitalBasis.amount (fixed); excess = strategy return minus baseline return " +
  "per session, both from their own blocks' daily logs.";

const SHARPE_METHODOLOGY =
  "Sharpe, skew, kurtosis (not excess) and every Sharpe threshold are per day, never " +
  "annualized. PSR = Phi((SR - SR*) sqrt(T-1) / sqrt(1 - skew SR + (kurtosis-1)/4 SR^2)), " +
  "SR* = 0. DSR(N) = PSR with SR* = SR0(N), the expected maximum Sharpe of N unskilled " +
  "trials: SR0 = sqrt(V) ((1-g) Phi^-1(1-1/N) + g Phi^-1(1-1/(N e))), g = Euler-Mascheroni, " +
  "V = trialSharpeVariance (daily units, default 1/T); SR0(1) = 0. Break-even N = largest N " +
  "with DSR(N) > confidence (0 when N = 1 fails). MinTRL = 1 + (1 - skew SR + " +
  "(kurtosis-1)/4 SR^2) (Phi^-1(confidence)/SR)^2 observations, null when SR <= 0 " +
  "(Bailey & Lopez de Prado 2012, 2014).";

export const fixedCapitalSchema = z
  .object({
    mode: z.literal("fixed"),
    amount: z.number().positive().describe("Capital every daily P&L is divided by, in dollars."),
  })
  .describe("Fixed capital basis: daily return = daily P&L / amount.");

export const markedCoverageSchema = z
  .object({
    from: z.string().describe("First calendar date of the window (YYYY-MM-DD)"),
    through: z.string().describe("Last calendar date of the window (YYYY-MM-DD)"),
  })
  .optional()
  .describe(
    "Optional window, e.g. the backtest range. Every NYSE session inside must have a daily-log " +
      "row in each block. Default: the daily log's range.",
  );

const sharpeInferenceInputSchema = z.object({
  blockId: z
    .string()
    .describe("Block folder name of the strategy: one strategy, with its Option Omega daily log"),
  strategy: z.string().describe("Strategy name in that block (case-insensitive)"),
  baseline: z
    .object({
      blockId: z.string().describe("Block folder name of the baseline, with its daily log"),
      strategy: z.string().describe("Strategy name in that block (case-insensitive)"),
    })
    .optional()
    .describe(
      "Optional baseline in its own block: the series becomes the daily excess of strategy " +
        "over it, session by session.",
    ),
  capitalBasis: fixedCapitalSchema,
  grid: z
    .literal("xnys")
    .default("xnys")
    .describe("Daily grid: every NYSE session (the only grid; stated so each call names it)."),
  coverage: markedCoverageSchema,
  trials: z
    .array(z.number().int().min(1))
    .min(1)
    .max(20)
    .default([1, 10, 100, 1000])
    .describe("Trial counts N for the DSR and SR0. Default [1, 10, 100, 1000]."),
  trialSharpeVariance: z
    .number()
    .positive()
    .optional()
    .describe(
      "Optional variance of the trials' Sharpe ratios in DAILY units (e.g. the cross-sectional " +
        "variance of an optimizer grid's daily Sharpes). Default 1/T.",
    ),
  confidence: z
    .number()
    .gt(0)
    .lt(1)
    .default(0.95)
    .describe("Confidence for the break-even N and MinTRL. Default 0.95."),
});

type SharpeInferenceInput = z.infer<typeof sharpeInferenceInputSchema>;

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

export interface MarkedArm {
  blockId: string;
  strategy: string;
  dailyLogs: DailyLogEntry[] | undefined;
  /** Strategy names of the block's trades. */
  strategies: string[];
}

export interface MarkedSeries {
  dates: string[];
  strategy: number[];
  baseline: number[] | null;
  window: DayWindow;
  windowSource: "coverage" | "dailyLog";
}

/** Daily P/L by date of one block's daily log, refusing what cannot be the strategy's marked equity. */
function markedPlByDate(arm: MarkedArm): Map<string, { pl: number; hasPl: boolean }> {
  const wanted = arm.strategy.toLowerCase();
  if (!arm.strategies.some((s) => s.toLowerCase() === wanted)) {
    throw new Error(
      `No trades found for strategy "${arm.strategy}" in block "${arm.blockId}". Strategies in ` +
        `the block: ${arm.strategies.join(", ")}.`,
    );
  }
  if (arm.strategies.length > 1) {
    throw new Error(
      `block "${arm.blockId}" holds ${arm.strategies.length} strategies (${arm.strategies.join(", ")}); ` +
        "its daily log is the whole book, not one strategy's marked equity. Import the " +
        `strategy's own Option Omega trade log and daily log into a block of its own ` +
        "(import_csv with dailyLogPath) and pass that block.",
    );
  }
  if (!arm.dailyLogs || arm.dailyLogs.length === 0) {
    throw new Error(
      `block "${arm.blockId}" has no daily log, so it has no marked daily equity. Import the ` +
        "strategy's Option Omega daily log with its trade log (import_csv with dailyLogPath) " +
        "into a block of its own and pass that block. Trade P&L spread over the days held is " +
        "not used: it smooths the series and overstates PSR and DSR.",
    );
  }
  const byDate = new Map<string, { pl: number; hasPl: boolean }>();
  for (const e of arm.dailyLogs) {
    const date = formatDateKey(e.date);
    if (byDate.has(date)) {
      throw new Error(`the daily log of block "${arm.blockId}" has two rows for ${date}.`);
    }
    byDate.set(date, { pl: e.dailyPl, hasPl: e.startingCapitalInputsProvided !== false });
  }
  return byDate;
}

function logRange(byDate: Map<string, unknown>): DayWindow {
  const dates = [...byDate.keys()].sort();
  return { from: dates[0], through: dates[dates.length - 1] };
}

/**
 * Daily returns on a fixed capital basis from the marked daily equity (daily
 * log) of a strategy block and an optional baseline block, on every NYSE
 * session of one window.
 */
export function markedDailyReturns(
  strategyArm: MarkedArm,
  baselineArm: MarkedArm | null,
  amount: number,
  coverage?: DayWindow,
): MarkedSeries {
  const arms = [strategyArm, ...(baselineArm ? [baselineArm] : [])];
  const logs = arms.map(markedPlByDate);
  let window: DayWindow;
  if (coverage !== undefined) {
    if (
      !isIsoDate(coverage.from) ||
      !isIsoDate(coverage.through) ||
      coverage.from > coverage.through
    ) {
      throw new Error(
        `coverage ${coverage.from} to ${coverage.through} is not a valid YYYY-MM-DD window.`,
      );
    }
    window = coverage;
  } else {
    const ranges = logs.map(logRange);
    window = {
      from: ranges.map((r) => r.from).sort()[ranges.length - 1],
      through: ranges.map((r) => r.through).sort()[0],
    };
    if (window.from > window.through) {
      throw new Error(
        `the daily logs of "${strategyArm.blockId}" (${ranges[0].from} to ${ranges[0].through}) and ` +
          `"${baselineArm!.blockId}" (${ranges[1].from} to ${ranges[1].through}) do not overlap.`,
      );
    }
  }
  let sessions: readonly string[];
  try {
    sessions = enumerateXnysSessionsV2(window.from, window.through);
  } catch (error) {
    throw new Error(
      `grid "xnys" covers NYSE sessions 2013-2030 only; window ${window.from} to ` +
        `${window.through} (${(error as Error).message}).`,
    );
  }
  const sessionSet = new Set(sessions);
  const values = logs.map((byDate, k) => {
    const arm = arms[k];
    const missing = sessions.filter((d) => !byDate.has(d));
    if (missing.length > 0) {
      throw new Error(
        `the daily log of block "${arm.blockId}" has no row for ${missing.length} NYSE session(s) ` +
          `in ${window.from} to ${window.through} (first ${missing[0]}). Re-import the Option ` +
          "Omega daily log over the whole window, or pass a coverage the daily log spans.",
      );
    }
    const noPl = sessions.filter((d) => !byDate.get(d)!.hasPl);
    if (noPl.length > 0) {
      throw new Error(
        `the daily log of block "${arm.blockId}" has no P/L on ${noPl.length} session(s) ` +
          `(first ${noPl[0]}). Re-import the Option Omega daily log with its P/L column.`,
      );
    }
    for (const [d, row] of byDate) {
      if (d >= window.from && d <= window.through && !sessionSet.has(d) && row.pl !== 0) {
        throw new Error(
          `the daily log of block "${arm.blockId}" has P/L ${row.pl} on ${d}, which is not an ` +
            "NYSE session; that P/L would be lost. Check the daily log's dates.",
        );
      }
    }
    return sessions.map((d) => byDate.get(d)!.pl / amount);
  });
  return {
    dates: [...sessions],
    strategy: values[0],
    baseline: baselineArm ? values[1] : null,
    window,
    windowSource: coverage !== undefined ? "coverage" : "dailyLog",
  };
}

export function markedArm(block: LoadedBlock, strategy: string): MarkedArm {
  return {
    blockId: block.blockId,
    strategy,
    dailyLogs: block.dailyLogs,
    strategies: [...new Set(block.trades.map((t) => t.strategy))].sort(),
  };
}

export function registerSharpeInferenceTool(server: McpServer, baseDir: string): void {
  server.registerTool(
    "get_sharpe_inference",
    {
      description:
        "Probabilistic and Deflated Sharpe Ratio of a strategy's daily returns on fixed capital, " +
        "or of its daily excess over a baseline strategy: PSR, DSR at each trial count N, the " +
        "expected maximum Sharpe of N unskilled trials (SR0), the break-even N and the minimum " +
        "track record length (MinTRL). All Sharpe figures are daily. " +
        MARKED_SERIES_METHODOLOGY +
        " " +
        SHARPE_METHODOLOGY,
      inputSchema: sharpeInferenceInputSchema,
    },
    withSyncedBlock(baseDir, async (input: SharpeInferenceInput) => {
      try {
        const block = await loadBlock(baseDir, input.blockId);
        const baselineBlock =
          input.baseline !== undefined ? await loadBlock(baseDir, input.baseline.blockId) : null;
        const series = markedDailyReturns(
          markedArm(block, input.strategy),
          baselineBlock ? markedArm(baselineBlock, input.baseline!.strategy) : null,
          input.capitalBasis.amount,
          input.coverage,
        );
        const returns =
          series.baseline !== null
            ? series.strategy.map((r, i) => r - series.baseline![i])
            : series.strategy;
        const result = sharpeInference(returns, {
          trials: input.trials,
          trialSharpeVariance: input.trialSharpeVariance,
          confidence: input.confidence,
        });
        const subject =
          input.baseline !== undefined
            ? `marked daily excess of "${input.strategy}" over "${input.baseline.strategy}"`
            : `marked daily returns of "${input.strategy}"`;
        const dsrText = Object.entries(result.dsr)
          .map(([n, p]) => `N=${n} ${p.toFixed(3)}`)
          .join(", ");
        const summary =
          `Sharpe inference, ${subject} on fixed capital ${input.capitalBasis.amount}: ` +
          `${result.observations} sessions ${series.window.from} to ${series.window.through}, ` +
          `daily Sharpe ${result.sharpe.toFixed(4)}, PSR ${result.psr.toFixed(4)}; DSR ${dsrText}; ` +
          `break-even N ${result.breakEvenTrialsCapped ? `>= ${result.breakEvenTrials}` : result.breakEvenTrials}; ` +
          `MinTRL ${result.minTrl === null ? "none (Sharpe not positive)" : `${Math.ceil(result.minTrl)} sessions`}.`;
        return createToolOutput(summary, {
          blockId: input.blockId,
          strategy: input.strategy,
          baselineBlockId: input.baseline?.blockId ?? null,
          baselineStrategy: input.baseline?.strategy ?? null,
          series: input.baseline !== undefined ? "excess" : "raw",
          seriesSource: "dailyLog",
          frequency: "daily",
          capitalBasis: input.capitalBasis,
          grid: "xnys",
          missingSessions: "refused",
          window: series.window,
          windowSource: series.windowSource,
          ...result,
          methodology: `${MARKED_SERIES_METHODOLOGY} ${SHARPE_METHODOLOGY}`,
        });
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error in get_sharpe_inference: ${(error as Error).message}`,
            },
          ],
          isError: true as const,
        };
      }
    }),
  );
}
