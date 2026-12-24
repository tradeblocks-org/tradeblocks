/**
 * Exit Analysis Tools
 *
 * MCP tools for analyzing exit triggers and decomposing P&L into greek factor
 * contributions. Both tools run trade replay internally -- a single tool call
 * fetches data, replays the trade, and analyzes the results.
 *
 * Tools registered:
 *   - analyze_exit_triggers -- Evaluate 15 trigger types against a replay P&L path
 *   - decompose_greeks -- Decompose P&L into delta/gamma/theta/vega/residual factors
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createToolOutput } from "../utils/output-formatter.ts";
import { handleReplayTrade } from "./replay.ts";
import { EARLY_CLOSE_TIME, earlyCloseNote } from "../utils/early-close.ts";
import {
  calendarDate,
  checkAgainstPosition,
  exitTimestamp,
  exitTriggerSchema,
  legGroupSchema,
  refuseDatesOfBlockTrade,
  tradeClock,
} from "./shared/exit-input-gate.ts";
import type { MarketStores } from "../market/stores/index.ts";
import {
  analyzeExitTriggers,
  type ExitTriggerConfig,
  type LegGroupConfig,
  type LegGroupResult,
} from "../utils/exit-triggers.ts";
import { decomposeGreeks, type LegGroupDef } from "../utils/greeks-decomposition.ts";
import { markPrice } from "../utils/trade-replay.ts";
import { addMoney, fromMoney, toMoneyField, type Money } from "../utils/money.ts";

// ---------------------------------------------------------------------------
// Leg schema (shared between both tools)
// ---------------------------------------------------------------------------

const legSchema = z.object({
  ticker: z.string(),
  strike: z.number(),
  type: z.enum(["C", "P"]),
  expiry: z.string(),
  quantity: z.number(),
  entry_price: z.number(),
});

// ---------------------------------------------------------------------------
// analyze_exit_triggers schema
// ---------------------------------------------------------------------------

export const analyzeExitTriggersSchema = z.object({
  // Replay inputs (same shape as replay_trade)
  legs: z
    .array(
      z.strictObject({
        ...legSchema.shape,
        expiry: calendarDate,
        quantity: legSchema.shape.quantity.refine((n) => n !== 0, "a leg needs a quantity"),
      }),
    )
    .optional(),
  block_id: z.string().optional(),
  trade_index: z.number().int().min(0).optional(),
  open_date: calendarDate.optional(),
  close_date: calendarDate.optional(),
  open_time: tradeClock
    .optional()
    .describe(
      "Trade entry time HH:MM ET. The P&L path starts at the first bar at or after this time " +
        "on open_date. Optional for explicit-leg mode (defaults to the first available bar on " +
        "open_date, with clockNote disclosing the omitted clock); auto-resolved from the " +
        "tradelog's time_opened in tradelog mode.",
    ),
  close_time: tradeClock
    .optional()
    .describe(
      "Trade close time HH:MM ET. The P&L path ends at the last bar at or before this time " +
        "on close_date. Optional for explicit-leg mode (defaults to the last available bar on " +
        "close_date, with clockNote disclosing the omitted clock); auto-resolved from the " +
        "tradelog's time_closed in tradelog mode.",
    ),
  multiplier: z.number().positive().default(100),

  triggers: z.array(exitTriggerSchema).describe("Exit triggers to evaluate against the P&L path"),

  actual_exit_timestamp: exitTimestamp
    .optional()
    .describe(
      "Actual exit time YYYY-MM-DD HH:MM for comparison with the first trigger that fired. " +
        "Compared at the last point at or before it.",
    ),

  leg_groups: z
    .array(legGroupSchema)
    .optional()
    .describe("Per-leg-group exit triggers for multi-structure strategies"),

  format: z
    .enum(["summary", "full"])
    .default("summary")
    .describe("Accepted for compatibility: both values return the same, complete response"),
});

// ---------------------------------------------------------------------------
// decompose_greeks schema
// ---------------------------------------------------------------------------

export const decomposeGreeksSchema = z.object({
  // Same replay inputs
  legs: z.array(legSchema).optional(),
  block_id: z.string().optional(),
  trade_index: z.number().optional(),
  open_date: z.string().optional(),
  close_date: z.string().optional(),
  multiplier: z.number().default(100),

  leg_groups: z
    .array(
      z.object({
        label: z.string(),
        leg_indices: z.array(z.number()),
      }),
    )
    .optional()
    .describe("Leg grouping for per-group vega attribution (e.g., front_month vs back_month)"),

  format: z
    .enum(["summary", "full"])
    .default("summary")
    .describe("'summary' shows ranked factors, 'full' includes per-step contributions"),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Reverse-map weekly roots to standard root for underlying/VIX fetching
const REVERSE_ROOT_MAP: Record<string, string> = {
  SPXW: "SPX",
  NDXP: "NDX",
  RUTW: "RUT",
};

/**
 * Extract the underlying root ticker from the first replay leg's OCC ticker.
 * Maps weekly roots (SPXW, NDXP) back to their standard root.
 */
function extractUnderlyingTicker(occTicker: string): string {
  const rootMatch = occTicker.match(/^([A-Z]+)/);
  const rawRoot = rootMatch ? rootMatch[1] : "";
  return REVERSE_ROOT_MAP[rawRoot] ?? rawRoot;
}

/**
 * Read VIX, VIX9D, or underlying minute bars via SpotStore and build a
 * timestamp->price map. Reads NEVER trigger provider calls — bars are
 * served from the local store, with a daily-aggregate fallback when
 * minute bars are absent (same pattern used in replay.ts for underlying
 * fetches). An empty map on cache miss is the silent-empty contract —
 * the trigger engine counts the points it could not evaluate.
 */
async function fetchPriceMap(
  stores: MarketStores,
  ticker: string,
  from: string,
  to: string,
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  try {
    let bars = await stores.spot.readBars(ticker, from, to);
    if (bars.length === 0) {
      try {
        bars = await stores.spot.readDailyBars(ticker, from, to);
      } catch {
        // No daily fallback available — return empty map
      }
    }
    // Defense-in-depth: skip any underlying bar with a zero/null OHLC value.
    // The underlying ticker (SPX/QQQ/etc.) always has a real price — a zero
    // is a provider gap that would corrupt the price map and downstream
    // trigger comparisons. Raw bars are left unfiltered upstream so option
    // tickers can keep legitimate "no trade" zero rows; this filter is
    // applied at the underlying-consumer site.
    for (const b of bars) {
      if (
        !Number.isFinite(b.open) ||
        b.open <= 0 ||
        !Number.isFinite(b.high) ||
        b.high <= 0 ||
        !Number.isFinite(b.low) ||
        b.low <= 0 ||
        !Number.isFinite(b.close) ||
        b.close <= 0
      )
        continue;
      const ts = `${b.date} ${b.time ?? ""}`.trim();
      map.set(ts, markPrice(b));
    }
  } catch {
    // Best-effort — empty map signals "trigger data unavailable"
  }
  return map;
}

function buildExplicitLegClockNote(openTime?: string, closeTime?: string): string | undefined {
  if (!openTime && !closeTime) {
    return (
      "Explicit-leg clocks not supplied (open_time, close_time): screened full open_date " +
      "through close_date bars without entry or close time truncation."
    );
  }
  if (!openTime) {
    return (
      "Explicit-leg entry clock not supplied (open_time): screened from the first available " +
      "bar on open_date through close_time."
    );
  }
  if (!closeTime) {
    return (
      "Explicit-leg close clock not supplied (close_time): screened from open_time through " +
      "the last available bar on close_date."
    );
  }
  return undefined;
}

export type AnalyzeExitTriggersToolResult = ReturnType<typeof analyzeExitTriggers> & {
  clockNote?: string;
  /** The replay's notes on its marks and greeks (see replay_trade). */
  replayNotes?: string[];
  /** Days on which the market closed early: no trigger can fire after that close. */
  earlyCloses?: string[];
  /** Set when the actual exit was given for a time after an early close. */
  actualExitNote?: string;
};

// ---------------------------------------------------------------------------
// handleAnalyzeExitTriggers
// ---------------------------------------------------------------------------

export async function handleAnalyzeExitTriggers(
  params: z.infer<typeof analyzeExitTriggersSchema>,
  baseDir: string,
  stores: MarketStores,
  injectedConn?: import("@duckdb/node-api").DuckDBConnection,
): Promise<AnalyzeExitTriggersToolResult> {
  const {
    legs: inputLegs,
    block_id,
    trade_index,
    open_date,
    close_date,
    open_time,
    close_time,
    multiplier,
    triggers,
    actual_exit_timestamp,
    leg_groups,
  } = params;

  refuseDatesOfBlockTrade(params);

  // 1. Run replay to get full P&L path with greeks
  const replayResult = await handleReplayTrade(
    {
      legs: inputLegs,
      block_id,
      trade_index,
      open_date,
      close_date,
      open_time,
      close_time,
      multiplier,
      format: "full",
      close_at: "trade",
    },
    baseDir,
    stores,
    injectedConn,
  );

  const pnlPath = replayResult.pnlPath;
  const replayLegs = replayResult.legs;

  let entryCostMoney: Money = 0;
  for (const leg of replayLegs) {
    entryCostMoney = addMoney(
      entryCostMoney,
      toMoneyField(leg.entryPrice * leg.quantity * leg.multiplier, "leg entry cost"),
      "entry cost",
    );
  }
  const entryCost = fromMoney(entryCostMoney);

  checkAgainstPosition(
    {
      legs: replayLegs,
      firstPoint: pnlPath[0].timestamp,
      lastPoint: pnlPath[pnlPath.length - 1].timestamp,
      entryCost,
    },
    { triggers, legGroups: leg_groups, actualExit: actual_exit_timestamp },
  );

  // 2. Determine date range from replay path
  const firstDate = pnlPath[0].timestamp.slice(0, 10);
  const lastDate = pnlPath[pnlPath.length - 1].timestamp.slice(0, 10);

  // 3. Check which external data maps are needed
  const allTriggerTypes = new Set(triggers.map((t) => t.type));
  const groupTriggerTypes = new Set(
    (leg_groups ?? []).flatMap((g) => g.triggers.map((t) => t.type)),
  );
  for (const t of groupTriggerTypes) allTriggerTypes.add(t);

  // Determine underlying ticker for underlying price triggers
  const underlyingTicker = extractUnderlyingTicker(replayLegs[0].occTicker);

  // Fetch VIX/VIX9D/underlying price maps as needed
  let vixPrices: Map<string, number> | undefined;
  let vix9dPrices: Map<string, number> | undefined;
  let underlyingPrices: Map<string, number> | undefined;

  const needsVix = allTriggerTypes.has("vixMove") || allTriggerTypes.has("vix9dVixRatio");
  const needsVix9d = allTriggerTypes.has("vix9dMove") || allTriggerTypes.has("vix9dVixRatio");
  const needsUnderlying = allTriggerTypes.has("underlyingPriceMove");

  if (needsVix) {
    vixPrices = await fetchPriceMap(stores, "VIX", firstDate, lastDate);
  }
  if (needsVix9d) {
    vix9dPrices = await fetchPriceMap(stores, "VIX9D", firstDate, lastDate);
  }
  if (needsUnderlying) {
    underlyingPrices = await fetchPriceMap(stores, underlyingTicker, firstDate, lastDate);
  }

  // 4. Add the entry cost and data maps to each trigger, inside leg groups too.
  //    Spreading the input keeps every field it accepts.
  const toConfig = (t: z.infer<typeof exitTriggerSchema>): ExitTriggerConfig => ({
    ...t,
    entryCost,
    multiplier,
    underlyingPrices,
    vixPrices,
    vix9dPrices,
  });
  const exitTriggers = triggers.map(toConfig);

  // 5. Map leg groups with their triggers
  const legGroupConfigs: LegGroupConfig[] | undefined = leg_groups?.map((g) => ({
    label: g.label,
    legIndices: g.leg_indices,
    triggers: g.triggers.map(toConfig),
  }));

  // 6. Run the pure analysis engine
  const analysisResult = analyzeExitTriggers({
    pnlPath,
    legs: replayLegs,
    triggers: exitTriggers,
    actualExitTimestamp: actual_exit_timestamp,
    legGroups: legGroupConfigs,
  });

  const clockNote =
    inputLegs && inputLegs.length > 0
      ? buildExplicitLegClockNote(open_time, close_time)
      : undefined;

  const [exitDate, exitTime] = (actual_exit_timestamp ?? "").split(" ");
  const actualExitNote =
    replayResult.earlyCloses?.includes(exitDate) && exitTime > EARLY_CLOSE_TIME
      ? `The actual exit at ${actual_exit_timestamp} is after the early close and has no price.` +
        (analysisResult.overall.actualExit
          ? ` It is compared with the last price, at ${analysisResult.overall.actualExit.timestamp}.`
          : "")
      : undefined;

  return {
    ...analysisResult,
    ...(actualExitNote ? { actualExitNote } : {}),
    ...(clockNote ? { clockNote } : {}),
    ...(replayResult.notes ? { replayNotes: replayResult.notes } : {}),
    ...(replayResult.earlyCloses ? { earlyCloses: replayResult.earlyCloses } : {}),
  };
}

// ---------------------------------------------------------------------------
// handleDecomposeGreeks
// ---------------------------------------------------------------------------

export async function handleDecomposeGreeks(
  params: z.infer<typeof decomposeGreeksSchema>,
  baseDir: string,
  stores: MarketStores,
  injectedConn?: import("@duckdb/node-api").DuckDBConnection,
): Promise<import("../utils/greeks-decomposition.ts").GreeksDecompositionResult> {
  const {
    legs: inputLegs,
    block_id,
    trade_index,
    open_date,
    close_date,
    multiplier,
    leg_groups,
    format,
  } = params;

  // 1. Run replay to get full P&L path with greeks
  const replayResult = await handleReplayTrade(
    {
      legs: inputLegs,
      block_id,
      trade_index,
      open_date,
      close_date,
      multiplier,
      format: "full",
      close_at: "trade",
    },
    baseDir,
    stores,
    injectedConn,
  );

  const pnlPath = replayResult.pnlPath;
  const replayLegs = replayResult.legs;

  // 2. Check greeks data availability
  if (pnlPath.length > 0 && !pnlPath[0].legGreeks) {
    throw new Error(
      "No greeks data available. Use the data-pipeline tools to backfill the option-leg quotes and underlying price data into the local cache.",
    );
  }

  // 3. Reuse the underlying prices already resolved during replay.
  const underlyingPrices = new Map<string, number>();
  for (const point of pnlPath) {
    if (point.underlyingPrice !== undefined) {
      underlyingPrices.set(point.timestamp, point.underlyingPrice);
    }
  }

  // 4. Map leg groups
  const legGroupDefs: LegGroupDef[] | undefined = leg_groups?.map((g) => ({
    label: g.label,
    legIndices: g.leg_indices,
  }));

  // 5. Build leg pricing inputs from OCC tickers for full revaluation
  const DIVIDEND_YIELDS: Record<string, number> = {
    SPX: 0.015,
    SPXW: 0.015,
    NDX: 0.015,
    NDXP: 0.015,
  };
  const rootMatch = replayLegs[0]?.occTicker.match(/^([A-Z]+)/);
  const rawRoot = rootMatch ? rootMatch[1] : "";
  const divYield = DIVIDEND_YIELDS[rawRoot] ?? 0;

  const legPricingInputs = replayLegs.map((leg) => {
    const m = leg.occTicker.match(/^[A-Z]+(\d{6})([CP])(\d{8})$/);
    if (!m) return { strike: 0, type: "C" as const, expiryDate: "" };
    return {
      strike: parseInt(m[3], 10) / 1000,
      type: m[2] as "C" | "P",
      expiryDate: `20${m[1].slice(0, 2)}-${m[1].slice(2, 4)}-${m[1].slice(4, 6)}`,
    };
  });

  // 6. Run decomposition with full revaluation
  const result = decomposeGreeks({
    pnlPath,
    legs: replayLegs,
    underlyingPrices: underlyingPrices.size > 0 ? underlyingPrices : undefined,
    legGroups: legGroupDefs,
    legPricingInputs,
    riskFreeRate: replayResult.riskFreeRate ?? 0.045,
    dividendYield: divYield,
  });

  // 7. Label each step with the timestamp of the bar it ends at (step i is
  //    pnlPath[i] → pnlPath[i+1]) so per-step consumers can place it in time.
  result.stepTimestamps = pnlPath.slice(1).map((p) => p.timestamp);
  if (replayResult.notes) result.replayNotes = replayResult.notes;
  if (replayResult.earlyCloses) result.earlyCloses = replayResult.earlyCloses;
  if (replayResult.adjustedLegPoints) result.adjustedLegPoints = replayResult.adjustedLegPoints;

  // 8. Strip steps if format="summary"
  if (format === "summary") {
    for (const factor of result.factors) {
      factor.steps = [];
    }
    if (result.legGroupVega) {
      for (const group of result.legGroupVega) {
        group.steps = [];
      }
    }
    delete result.stepTimestamps;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

const groupText = (group: LegGroupResult): string => `Leg group ${group.result.summary}`;

export function registerExitAnalysisTools(
  server: McpServer,
  baseDir: string,
  stores: MarketStores,
): void {
  server.registerTool(
    "analyze_exit_triggers",
    {
      description:
        "Analyze when exit triggers would fire on a trade replay. Runs replay internally " +
        "-- provide block_id + trade_index or explicit legs. Evaluates 14 trigger types " +
        "(profit target, stop loss, trailing stop, DTE, DIT, clock time, underlying move, " +
        "delta, VIX moves, S/L ratio) against minute-by-minute P&L path with greeks. " +
        "In explicit-leg mode, pass optional open_time and close_time (HH:MM ET) to bound the " +
        "evaluation window; when either is omitted, full open_date/close_date bars are screened " +
        "and disclosed in clockNote. " +
        "Reads VIX/VIX9D/underlying bars from SpotStore (cache only); use the data-pipeline " +
        "tools to backfill cache. checks lists, per trigger, how many points were evaluated out of " +
        "how many: notChecked or partlyChecked does not mean that the trigger did not fire.",
      inputSchema: analyzeExitTriggersSchema,
    },
    async (params) => {
      try {
        const result = await handleAnalyzeExitTriggers(params, baseDir, stores);

        // Each group's summary says what fired and what was not checked in that group.
        const parts = [result.overall.summary, ...(result.legGroups ?? []).map(groupText)];
        if (result.clockNote) parts.push(`Note: ${result.clockNote}`);
        for (const date of result.earlyCloses ?? []) parts.push(`Note: ${earlyCloseNote(date)}`);
        if (result.actualExitNote) parts.push(result.actualExitNote);
        const summary = parts.join(" ");
        return createToolOutput(summary, result);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error analyzing exit triggers: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "decompose_greeks",
    {
      description:
        "Decompose a trade's P&L into greek factor contributions (delta, gamma, theta, " +
        "vega, residual). Runs replay internally. Shows which factor drove P&L movement " +
        "and by how much. For calendar/double-calendar strategies, includes per-leg-group " +
        "vega attribution showing front vs back month IV divergence. " +
        "Reads option-leg quotes via QuoteStore and underlying bars via SpotStore (cache only); " +
        "a leg with no usable cached quotes returns an error naming the leg. " +
        "Use the data-pipeline tools to backfill cache.",
      inputSchema: decomposeGreeksSchema,
    },
    async (params) => {
      try {
        const result = await handleDecomposeGreeks(params, baseDir, stores);

        const early = (result.earlyCloses ?? []).map((date) => ` ${earlyCloseNote(date)}`);
        return createToolOutput(result.summary + early.join(""), result);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error decomposing greeks: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    },
  );
}
