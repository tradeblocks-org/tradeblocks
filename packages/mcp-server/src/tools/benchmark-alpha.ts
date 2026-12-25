/**
 * Benchmark Alpha Tool
 *
 * get_benchmark_alpha: CAPM alpha of a strategy's daily returns on fixed
 * capital against a beta-matched benchmark (beta in the underlying, 1 - beta
 * in 3-month T-bills, FRED DTB3), with Newey-West (HAC) standard errors. The
 * daily series is the marked daily equity get_sharpe_inference uses (the
 * block's daily log, one strategy per block); the underlying's daily closes
 * come from the local market store (never a provider call).
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  benchmarkAlpha,
  enumerateXnysSessionsV2,
  resolveTreasuryRateByKey,
} from "@tradeblocks/lib";
import type { MarketStores } from "../market/stores/index.ts";
import { loadBlock } from "../utils/block-loader.ts";
import { createToolOutput } from "../utils/output-formatter.ts";
import { withSyncedBlock } from "./middleware/sync-middleware.ts";
import {
  MARKED_SERIES_METHODOLOGY,
  fixedCapitalSchema,
  markedArm,
  markedCoverageSchema,
  markedDailyReturns,
} from "./blocks/sharpe-inference.ts";

const ALPHA_METHODOLOGY =
  "Regression of daily excess returns: strategy - rf = alpha + beta (underlying - rf) + e, OLS. " +
  "Underlying return = close / previous session close - 1 from the market store's RTH daily " +
  "bars. rf = FRED DTB3 annual % / 100 / 252 per day (TradeBlocks' Sharpe convention; prior " +
  "published day on holidays). Benchmark = beta in the underlying + (1 - beta) in T-bills; " +
  "alpha = the strategy's mean daily excess over it. Standard errors Newey-West (1987), " +
  "Bartlett weights, lag floor(4 (T/100)^(2/9)) unless given, no small-sample correction; " +
  "p-values from the normal distribution.";

const benchmarkAlphaInputSchema = z.object({
  blockId: z
    .string()
    .describe("Block folder name of the strategy: one strategy, with its Option Omega daily log"),
  strategy: z.string().describe("Strategy name in that block (case-insensitive)"),
  benchmark: z
    .object({
      ticker: z
        .string()
        .min(1)
        .describe("Underlying whose daily closes form the benchmark, e.g. SPX"),
    })
    .describe("The underlying of the beta-matched benchmark."),
  riskFree: z
    .literal("DTB3")
    .default("DTB3")
    .describe(
      "Risk-free series: FRED DTB3, the 3-month T-bill rate TradeBlocks bundles for Sharpe.",
    ),
  hac: z
    .object({
      lags: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Newey-West lag. Default floor(4 (T/100)^(2/9))."),
    })
    .default({})
    .describe("Newey-West (HAC) standard errors."),
  capitalBasis: fixedCapitalSchema,
  coverage: markedCoverageSchema,
});

type BenchmarkAlphaInput = z.infer<typeof benchmarkAlphaInputSchema>;

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function registerBenchmarkAlphaTool(
  server: McpServer,
  baseDir: string,
  stores: MarketStores,
): void {
  server.registerTool(
    "get_benchmark_alpha",
    {
      description:
        "CAPM alpha of a strategy against a beta-matched benchmark (the underlying + 3-month " +
        "T-bills, FRED DTB3) with Newey-West (HAC) errors, on the marked daily returns of a " +
        "fixed capital basis. Needs the underlying's daily bars in the market store over the window " +
        "(plus one session before it); a missing day is refused, never filled. " +
        MARKED_SERIES_METHODOLOGY +
        " " +
        ALPHA_METHODOLOGY,
      inputSchema: benchmarkAlphaInputSchema,
    },
    withSyncedBlock(baseDir, async (input: BenchmarkAlphaInput) => {
      try {
        const block = await loadBlock(baseDir, input.blockId);
        const series = markedDailyReturns(
          markedArm(block, input.strategy),
          null,
          input.capitalBasis.amount,
          input.coverage,
        );
        const ticker = input.benchmark.ticker.toUpperCase();
        // Ten calendar days back always hold the session before the window's first day.
        const bars = await stores.spot.readDailyBars(
          ticker,
          addDays(series.window.from, -10),
          series.window.through,
        );
        const closeByDate = new Map(bars.map((b) => [b.date, b.close]));
        // The first return needs the close of the session just before the window; an older one
        // would be a return over several days.
        const sessions = enumerateXnysSessionsV2(
          addDays(series.window.from, -10),
          series.window.through,
        );
        const previousSession = new Map(sessions.map((d, i) => [d, sessions[i - 1]]));
        const missing: string[] = [];
        const underlying: number[] = [];
        for (const d of series.dates) {
          const close = closeByDate.get(d);
          const before = previousSession.get(d);
          const prev = before !== undefined ? closeByDate.get(before) : undefined;
          if (close === undefined || prev === undefined) {
            missing.push(close === undefined ? d : `${d} (no close of the session before)`);
            underlying.push(Number.NaN);
          } else {
            underlying.push(close / prev - 1);
          }
        }
        if (missing.length > 0) {
          throw new Error(
            `${missing.length} of ${series.dates.length} days have no ${ticker} daily bar ` +
              `(first: ${missing.slice(0, 5).join(", ")}). Import ${ticker} daily bars for ` +
              `${addDays(series.window.from, -10)} to ${series.window.through}, or narrow coverage.`,
          );
        }
        const resolutions: Record<string, number> = {};
        const riskFree = series.dates.map((d) => {
          const r = resolveTreasuryRateByKey(d);
          resolutions[r.resolution] = (resolutions[r.resolution] ?? 0) + 1;
          return r.annualRateBasisPoints / 100 / 100 / 252;
        });
        const result = benchmarkAlpha({
          strategy: series.strategy,
          underlying,
          riskFree,
          lags: input.hac.lags,
        });
        const amount = input.capitalBasis.amount;
        const staleDays =
          (resolutions["stale-after-latest"] ?? 0) + (resolutions["clamped-earliest"] ?? 0);
        const summary =
          `Benchmark alpha of "${input.strategy}" vs ${result.weights.underlying.toFixed(3)} ${ticker} + ` +
          `${result.weights.tbill.toFixed(3)} T-bills (DTB3), ${result.observations} sessions ` +
          `${series.window.from} to ${series.window.through}: alpha ${(result.alpha.estimate * 252 * 100).toFixed(2)}% ` +
          `a year (${(result.alpha.estimate * amount).toFixed(2)} USD/day), HAC t ${result.alpha.t.toFixed(2)}, ` +
          `p ${result.alpha.p.toFixed(4)} (lag ${result.lags}); beta ${result.beta.estimate.toFixed(3)} ` +
          `(t ${result.beta.t.toFixed(2)}), R^2 ${result.rSquared.toFixed(3)}` +
          (staleDays > 0
            ? `; ${staleDays} day(s) outside the DTB3 table used its nearest rate`
            : "") +
          ".";
        return createToolOutput(summary, {
          blockId: input.blockId,
          strategy: input.strategy,
          benchmark: { ticker, riskFree: "DTB3" },
          seriesSource: "dailyLog",
          frequency: "daily",
          capitalBasis: input.capitalBasis,
          window: series.window,
          windowSource: series.windowSource,
          ...result,
          alphaAnnualized: result.alpha.estimate * 252,
          alphaUsdPerDay: result.alpha.estimate * amount,
          riskFreeResolution: resolutions,
          methodology: `${MARKED_SERIES_METHODOLOGY} ${ALPHA_METHODOLOGY}`,
        });
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error in get_benchmark_alpha: ${(error as Error).message}`,
            },
          ],
          isError: true as const,
        };
      }
    }),
  );
}
