/**
 * Batch Exit Analysis Tool
 *
 * MCP tool that evaluates a candidate exit policy across multiple trades in a
 * block. Queries trades from DuckDB, replays each one from the local
 * market-data cache, evaluates the candidate policy via the pure batch exit
 * analysis engine, and returns aggregate statistics with per-trigger
 * attribution.
 *
 * Tools registered:
 *   - batch_exit_analysis -- Evaluate a candidate exit policy across an entire block
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getConnection } from "../db/connection.ts";
import { createToolOutput } from "../utils/output-formatter.ts";
import { handleReplayTrade } from "./replay.ts";
import {
  batchExitTriggerSchema,
  calendarDate,
  checkAgainstPosition,
  noLegGroups,
} from "./shared/exit-input-gate.ts";
import {
  analyzeBatch,
  type TradeInput,
  type BatchExitConfig,
  type BatchExitResult,
} from "../utils/batch-exit-analysis.ts";
import { getProfile } from "../db/profile-schemas.ts";
import type { MarketStores } from "../market/stores/index.ts";
import { addMoney, fromMoney, toMoneyField, type Money } from "../utils/money.ts";

// ---------------------------------------------------------------------------
// Concurrency limiter — hand-rolled semaphore, no external dependency (D-15)
// ---------------------------------------------------------------------------

/**
 * Simple concurrency limiter. Runs async tasks with at most `limit` in flight.
 * No external dependency — hand-rolled semaphore pattern per D-15.
 */
async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;

  async function worker(): Promise<void> {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Zod Schema
// ---------------------------------------------------------------------------

export const batchExitAnalysisSchema = z.object({
  block_id: z.string().describe("Block ID to analyze trades from"),

  strategy: z
    .string()
    .min(1)
    .optional()
    .describe("Filter trades by strategy name (case-insensitive ILIKE)"),

  date_range: z
    .strictObject({
      from: calendarDate.optional().describe("Start date YYYY-MM-DD"),
      to: calendarDate.optional().describe("End date YYYY-MM-DD"),
    })
    .optional()
    .describe("Filter trades by date range"),

  candidate_policy: z
    .array(batchExitTriggerSchema)
    .describe(
      "Candidate exit policy triggers to evaluate -- same schema as analyze_exit_triggers, except " +
        "that underlyingPriceMove, vixMove, vix9dMove, vix9dVixRatio and dteExit are refused and " +
        "ditExit counts from each trade's own open date.",
    ),

  leg_groups: noLegGroups,

  baseline_mode: z
    .enum(["actual", "holdToEnd"])
    .default("actual")
    .describe(
      "'actual' compares candidate vs trade's actual P&L; 'holdToEnd' compares vs last replay timestamp",
    ),

  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe("Max trades to analyze. Most recent trades selected"),

  min_pl: z.number().optional().describe("Only include trades with actual P&L >= this value"),

  max_pl: z.number().optional().describe("Only include trades with actual P&L <= this value"),

  multiplier: z.number().positive().default(100).describe("Contract multiplier (default 100)"),

  format: z
    .enum(["summary", "full"])
    .default("summary")
    .describe(
      "'summary' returns aggregate stats + trigger attribution; 'full' adds per-trade breakdown",
    ),
});

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function handleBatchExitAnalysis(
  params: z.infer<typeof batchExitAnalysisSchema>,
  baseDir: string,
  stores: MarketStores, // Phase 4 CONSUMER-01 — threaded through for Wave 2+ rewrite.
  injectedConn?: import("@duckdb/node-api").DuckDBConnection,
): Promise<BatchExitResult> {
  const {
    block_id,
    strategy,
    date_range,
    candidate_policy,
    baseline_mode,
    limit,
    min_pl,
    max_pl,
    multiplier,
    format,
  } = params;

  // 1. Query trades from DuckDB with deterministic ROW_NUMBER ordering
  const conn = injectedConn ?? (await getConnection(baseDir));

  // Filter values are query parameters.
  const queryParams: Array<string | number> = [];
  const bind = (value: string | number): string => `$${queryParams.push(value)}`;
  const blockIdParam = bind(block_id);

  const filterClauses: string[] = [];
  if (strategy) filterClauses.push(`strategy ILIKE ${bind(`%${strategy}%`)}`);
  if (date_range?.from) {
    filterClauses.push(`date_opened >= CAST(${bind(date_range.from)} AS DATE)`);
  }
  if (date_range?.to) {
    filterClauses.push(`date_opened <= CAST(${bind(date_range.to)} AS DATE)`);
  }
  if (min_pl !== undefined) filterClauses.push(`pl >= ${bind(min_pl)}`);
  if (max_pl !== undefined) filterClauses.push(`pl <= ${bind(max_pl)}`);

  // ROW_NUMBER must be computed over the FULL block (no strategy/date filters)
  // because handleReplayTrade resolves trade_index as OFFSET against the full block.
  // Filters are applied AFTER numbering to preserve the global index.
  const query = `
    WITH numbered AS (
      SELECT *, ROW_NUMBER() OVER (ORDER BY date_opened, rowid) - 1 AS trade_idx
      FROM trades.trade_data
      WHERE block_id = ${blockIdParam}
    )
    SELECT trade_idx, pl, date_opened
    FROM numbered
    ${filterClauses.length > 0 ? "WHERE " + filterClauses.join(" AND ") : ""}
    ORDER BY date_opened DESC
    LIMIT ${bind(limit)}
  `;

  const queryResult = await conn.runAndReadAll(query, queryParams);
  const rows = queryResult.getRows();

  if (rows.length === 0) {
    const emptyResult: BatchExitResult = {
      aggregate: {
        totalTrades: 0,
        winningTrades: 0,
        losingTrades: 0,
        winRate: 0,
        totalPnl: 0,
        avgPnl: 0,
        avgWin: 0,
        avgLoss: 0,
        maxWin: 0,
        maxLoss: 0,
        profitFactor: 0,
        maxDrawdown: 0,
        sharpeRatio: null,
        maxWinStreak: 0,
        maxLossStreak: 0,
        baselineTotalPnl: 0,
        totalPnlDelta: 0,
        baselineWinRate: 0,
      },
      triggerAttribution: [],
      perTrade: [],
      baselineMode: baseline_mode,
      summary: "Analyzed 0 trades: no matching trades found.",
    };
    return emptyResult;
  }

  // 2. Replay trades in parallel with concurrency limit (D-14)
  const MAX_CONCURRENT_REPLAYS = 5;

  type ReplayOutcome =
    | { ok: true; input: TradeInput; earlyCloses?: string[] }
    | { ok: false; tradeIndex: number; dateOpened: string; error: string };

  const outcomes = await mapWithLimit(
    rows,
    MAX_CONCURRENT_REPLAYS,
    async (row): Promise<ReplayOutcome> => {
      const tradeIdx = Number(row[0] ?? 0);
      const pl = Number(row[1] ?? 0);
      const dateOpened = String(row[2] ?? "");

      try {
        // Always pass format:'full' to get complete pnlPath for analyzeBatch.
        // params.format controls the batch output density, not the replay resolution.
        const replayResult = await handleReplayTrade(
          {
            block_id,
            trade_index: tradeIdx,
            multiplier,
            format: "full",
            close_at: "trade",
          },
          baseDir,
          stores,
          injectedConn,
        );

        let tradeEntryCostMoney: Money = 0;
        for (const leg of replayResult.legs) {
          tradeEntryCostMoney = addMoney(
            tradeEntryCostMoney,
            toMoneyField(leg.entryPrice * leg.quantity * leg.multiplier, "leg entry cost"),
            "entry cost",
          );
        }
        const tradeEntryCost = fromMoney(tradeEntryCostMoney);

        // A trade that cannot answer the policy is listed in skippedTrades, not counted.
        const { pnlPath } = replayResult;
        checkAgainstPosition(
          {
            legs: replayResult.legs,
            firstPoint: pnlPath[0].timestamp,
            lastPoint: pnlPath[pnlPath.length - 1].timestamp,
            entryCost: tradeEntryCost,
          },
          { triggers: candidate_policy },
        );

        return {
          ok: true,
          earlyCloses: replayResult.earlyCloses,
          input: {
            tradeIndex: tradeIdx,
            dateOpened,
            actualPnl: pl,
            pnlPath: replayResult.pnlPath,
            legs: replayResult.legs,
            entryCost: tradeEntryCost,
            adjustedLegPoints: replayResult.adjustedLegPoints,
          },
        };
      } catch (err) {
        return {
          ok: false,
          tradeIndex: Number(row[0] ?? 0),
          dateOpened: String(row[2] ?? ""),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  const tradeInputs: TradeInput[] = [];
  const skippedTrades: Array<{ tradeIndex: number; dateOpened: string; error: string }> = [];
  const earlyCloses: Array<{ tradeIndex: number; dates: string[] }> = [];

  for (const outcome of outcomes) {
    if (outcome.ok) {
      tradeInputs.push(outcome.input);
      if (outcome.earlyCloses) {
        earlyCloses.push({ tradeIndex: outcome.input.tradeIndex, dates: outcome.earlyCloses });
      }
    } else {
      skippedTrades.push({
        tradeIndex: outcome.tradeIndex,
        dateOpened: outcome.dateOpened,
        error: outcome.error,
      });
    }
  }

  // 3. Build BatchExitConfig
  const config: BatchExitConfig = {
    candidatePolicy: candidate_policy.map((t) => ({ ...t, multiplier })),
    baselineMode: baseline_mode,
    format,
  };

  // 4. Run the pure batch analysis engine
  const result = analyzeBatch(tradeInputs, config);

  // 5. Augment summary with skip info if any trades were skipped
  if (skippedTrades.length > 0) {
    result.summary = result.summary.replace(
      /^Analyzed (\d+) trades/,
      `Analyzed ${tradeInputs.length} trades (${skippedTrades.length} skipped, see skippedTrades)`,
    );
    result.skippedTrades = skippedTrades;
  }

  if (earlyCloses.length > 0) {
    result.earlyCloses = earlyCloses;
    result.summary +=
      ` ${earlyCloses.length} trade(s) were held on a day the market closed early; ` +
      "quotes after that close are not used (see earlyCloses).";
  }

  // 6. Load profile context if strategy is specified (per D-16)
  if (strategy) {
    try {
      const profileConn = injectedConn ?? (await getConnection(baseDir));
      const profile = await getProfile(profileConn, block_id, strategy, baseDir);
      if (profile) {
        result.profileContext = {
          structureType: profile.structureType,
          exitRules: profile.exitRules.map((r) => r.description ?? `${r.type} ${r.trigger}`),
        };
      }
    } catch {
      // Profile is informational context, not critical — swallow errors
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerBatchExitAnalysisTools(
  server: McpServer,
  baseDir: string,
  stores: MarketStores, // Phase 4 CONSUMER-01 — threaded through for Wave 2+ rewrite.
): void {
  server.registerTool(
    "batch_exit_analysis",
    {
      description:
        "Screen a candidate exit policy on a sample of up to 200 trades in a block using cached quotes. " +
        "Replays each sampled trade, evaluates exit triggers on the whole position against the " +
        "minute-level P&L path, " +
        "and returns aggregate statistics (win rate, profit factor, drawdown, and a legacy " +
        "nonannualized trade-P&L signal-to-noise value in sharpeRatio). That legacy field is not " +
        "comparable to the daily-return Sharpe from get_statistics. Includes per-trigger attribution. " +
        "Leg-group triggers (leg_groups), underlying and VIX price triggers and dteExit are " +
        "refused; use analyze_exit_triggers for those. " +
        "Reads option-leg quotes via QuoteStore and underlying bars via SpotStore (cache only); " +
        "trades with missing data, or that cannot answer the policy (a leg it names is missing), are listed in skippedTrades and " +
        "not counted. Use the data-pipeline tools to backfill cache, " +
        "and strategy profiles to iterate on exit rules. Confirm a surviving exit policy in a native Option Omega backtest.",
      inputSchema: batchExitAnalysisSchema,
    },
    async (params) => {
      try {
        const result = await handleBatchExitAnalysis(params, baseDir, stores);
        return createToolOutput(result.summary, result);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error in batch exit analysis: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    },
  );
}
