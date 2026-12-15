/**
 * Slippage Analysis Helpers
 *
 * Re-exports from @tradeblocks/lib. All trade matching and scaling logic
 * has been consolidated into packages/lib/calculations/trade-matching.ts.
 *
 * This file preserves existing import paths for MCP server consumers.
 */

import { z } from "zod";

export {
  formatDateKey,
  truncateTimeToMinute,
  parseHourFromTime,
  getIsoWeekKey,
  getMonthKey,
  type MatchedTradeData,
  type NotionalMultiplierConfig,
  applyDateRangeFilter,
  applyStrategyFilter,
  applyAccountFilter,
  applyNotionalMultiplier,
  resolveNotionalMultiplier,
  validateNotionalMultiplierConfig,
  calculateScaledPl,
  matchTrades,
} from "@tradeblocks/lib";

/**
 * Shared Zod input schema for opt-in notionalMultiplier across MCP tools.
 * Accepts either a positive finite scalar (e.g. 10 for XSP live vs SPX backtest)
 * or a per-strategy map of positive finite numbers (e.g. { "XSP-IC": 10 }).
 */
export const notionalMultiplierInputSchema = z
  .union([
    z.number().finite().positive(),
    z.record(z.string().min(1), z.number().finite().positive()),
  ])
  .optional()
  .describe(
    'Optional notional multiplier applied to live reporting dollar/price values before comparison (default: 1, or the block\'s saved setting). Use a number (e.g. 10 for XSP live vs SPX backtest) or a per-strategy map (e.g. {"XSP-IC": 10}).',
  );
