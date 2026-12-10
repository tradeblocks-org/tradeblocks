/**
 * Trade Matching & Scaling Utilities
 *
 * Pure business logic for matching backtest trades to actual (reporting log)
 * trades and computing scaled P/L comparisons. Used by live alignment engine,
 * slippage analysis, and discrepancy analysis.
 */

import type { Trade } from "../models/trade.ts";
import type { ReportingTrade } from "../models/reporting-trade.ts";
import { matchTradeSets } from "./trade-set-alignment.ts";

/**
 * Helper to format date key for trade matching
 */
export function formatDateKey(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Helper to truncate time to minute precision for matching
 */
export function truncateTimeToMinute(time: string | undefined): string {
  if (!time) return "00:00";
  const match = time.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*([AP]M)?$/i);
  if (!match) return "00:00";

  let hour = Number(match[1]);
  const period = match[3]?.toUpperCase();
  if (period) {
    if (hour < 1 || hour > 12) return "00:00";
    hour = (hour % 12) + (period === "PM" ? 12 : 0);
  } else if (hour > 23) {
    return "00:00";
  }

  return `${String(hour).padStart(2, "0")}:${match[2]}`;
}

/**
 * Helper to parse hour from time string
 */
export function parseHourFromTime(timeOpened: string | undefined): number | null {
  if (!timeOpened || typeof timeOpened !== "string") return null;
  const parts = timeOpened.split(":");
  if (parts.length < 1) return null;
  const hour = parseInt(parts[0], 10);
  if (isNaN(hour) || hour < 0 || hour > 23) return null;
  return hour;
}

/**
 * Helper to get ISO week key (YYYY-Www format)
 */
export function getIsoWeekKey(dateStr: string): string {
  const [yearStr, monthStr, dayStr] = dateStr.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr) - 1;
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, month, day));
  const thursday = new Date(date.getTime());
  const dayOfWeek = thursday.getUTCDay() || 7;
  thursday.setUTCDate(thursday.getUTCDate() + (4 - dayOfWeek));
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil(((thursday.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${thursday.getUTCFullYear()}-W${String(weekNum).padStart(2, "0")}`;
}

/**
 * Helper to get month key (YYYY-MM format)
 */
export function getMonthKey(dateStr: string): string {
  return dateStr.substring(0, 7);
}

/**
 * Matched trade data for slippage analysis
 */
export interface MatchedTradeData {
  date: string;
  strategy: string;
  account?: string;
  timeOpened: string;
  totalSlippage: number;
  openingVix?: number;
  closingVix?: number;
  gap?: number;
  movement?: number;
  hourOfDay: number | null;
  contracts: number;
}

/**
 * Per-block scalar or per-strategy map of positive finite notional multipliers
 * applied to live reporting trade dollar/price values before comparison against
 * backtest trades (e.g. 10 for XSP live vs SPX backtest). Defaults to 1 when omitted.
 */
export type NotionalMultiplierConfig = number | Record<string, number>;

function validateNotionalMultiplierValue(value: number, label = "notionalMultiplier"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a finite positive number`);
  }
  return value;
}

/**
 * Validate a notionalMultiplier configuration (scalar or per-strategy map).
 */
export function validateNotionalMultiplierConfig(config: NotionalMultiplierConfig): void {
  if (typeof config === "number") {
    validateNotionalMultiplierValue(config);
    return;
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("notionalMultiplier must be a positive number or strategy-to-number map");
  }
  for (const [key, value] of Object.entries(config)) {
    validateNotionalMultiplierValue(value, `notionalMultiplier["${key}"]`);
  }
}

/**
 * Resolve the effective notional multiplier for a given strategy name.
 * Lookup order for map configs: exact key -> case-insensitive trimmed key -> "*" / "default" -> 1.
 */
export function resolveNotionalMultiplier(
  strategy: string,
  notionalMultiplier?: NotionalMultiplierConfig,
): number {
  if (notionalMultiplier === undefined) return 1;
  if (typeof notionalMultiplier === "number") {
    return validateNotionalMultiplierValue(notionalMultiplier);
  }
  validateNotionalMultiplierConfig(notionalMultiplier);

  if (Object.hasOwn(notionalMultiplier, strategy)) {
    return notionalMultiplier[strategy];
  }
  const needle = strategy.trim().toLowerCase();
  for (const [key, value] of Object.entries(notionalMultiplier)) {
    if (key.trim().toLowerCase() === needle) {
      return value;
    }
  }
  if (Object.hasOwn(notionalMultiplier, "*")) {
    return notionalMultiplier["*"];
  }
  if (Object.hasOwn(notionalMultiplier, "default")) {
    return notionalMultiplier["default"];
  }
  return 1;
}

/**
 * Scale live reporting trade dollar/price fields by a notional multiplier before
 * backtest comparison. Returns the original array unchanged when multiplier is
 * omitted or effectively 1 for all trades.
 */
export function applyNotionalMultiplier(
  trades: ReportingTrade[],
  notionalMultiplier?: NotionalMultiplierConfig,
): ReportingTrade[] {
  if (notionalMultiplier === undefined) return trades;
  validateNotionalMultiplierConfig(notionalMultiplier);
  if (typeof notionalMultiplier === "number" && notionalMultiplier === 1) {
    return trades;
  }

  let changed = false;
  const scaled = trades.map((trade) => {
    const multiplier = resolveNotionalMultiplier(trade.strategy, notionalMultiplier);
    if (multiplier === 1) return trade;
    changed = true;
    return {
      ...trade,
      pl: trade.pl * multiplier,
      openingPrice: trade.openingPrice * multiplier,
      initialPremium: trade.initialPremium * multiplier,
      ...(trade.closingPrice !== undefined
        ? { closingPrice: trade.closingPrice * multiplier }
        : {}),
      ...(trade.avgClosingCost !== undefined
        ? { avgClosingCost: trade.avgClosingCost * multiplier }
        : {}),
    };
  });

  return changed ? scaled : trades;
}

/**
 * Apply date range filter to trades
 */
export function applyDateRangeFilter<T extends { dateOpened: Date }>(
  trades: T[],
  dateRange?: { from?: string; to?: string },
): T[] {
  if (!dateRange || (!dateRange.from && !dateRange.to)) {
    return trades;
  }

  return trades.filter((t) => {
    const tradeDate = formatDateKey(new Date(t.dateOpened));
    if (dateRange.from && tradeDate < dateRange.from) return false;
    if (dateRange.to && tradeDate > dateRange.to) return false;
    return true;
  });
}

/**
 * Apply strategy filter to trades
 */
export function applyStrategyFilter<T extends { strategy: string }>(
  trades: T[],
  strategy?: string,
): T[] {
  if (!strategy) return trades;
  return trades.filter((t) => t.strategy.toLowerCase() === strategy.toLowerCase());
}

/**
 * Apply account filter to reporting trades (case-insensitive trimmed match).
 */
export function applyAccountFilter<T extends { account?: string }>(
  trades: T[],
  account?: string,
): T[] {
  if (!account) return trades;
  const needle = account.trim().toLowerCase();
  return trades.filter((t) => t.account !== undefined && t.account.trim().toLowerCase() === needle);
}

/**
 * Calculate scaled P/L values for slippage comparison
 */
export function calculateScaledPl(
  btPl: number,
  actualPl: number,
  btContracts: number,
  actualContracts: number,
  scaling: "raw" | "perContract" | "toReported",
  notionalMultiplier = 1,
): { scaledBtPl: number; scaledActualPl: number } {
  validateNotionalMultiplierValue(notionalMultiplier);
  let scaledBtPl = btPl;
  let scaledActualPl = notionalMultiplier === 1 ? actualPl : actualPl * notionalMultiplier;

  if (scaling === "perContract") {
    scaledBtPl = btContracts > 0 ? btPl / btContracts : 0;
    scaledActualPl = actualContracts > 0 ? scaledActualPl / actualContracts : 0;
  } else if (scaling === "toReported") {
    if (btContracts > 0 && actualContracts > 0) {
      const scalingFactor = actualContracts / btContracts;
      scaledBtPl = btPl * scalingFactor;
    } else if (btContracts === 0) {
      scaledBtPl = 0;
    }
  }

  return { scaledBtPl, scaledActualPl };
}

/**
 * Match backtest trades to actual trades and calculate slippage
 */
export function matchTrades(
  backtestTrades: Trade[],
  actualTrades: ReportingTrade[],
  scaling: "raw" | "perContract" | "toReported",
  notionalMultiplier?: NotionalMultiplierConfig,
): {
  matchedTrades: MatchedTradeData[];
  unmatchedBacktestCount: number;
  unmatchedActualCount: number;
} {
  const scaledActualTrades = applyNotionalMultiplier(actualTrades, notionalMultiplier);
  const {
    matched,
    unmatchedBacktestIndices,
    unmatchedActualIndices,
    unusableBacktest,
    unusableActual,
  } = matchTradeSets(backtestTrades, scaledActualTrades);

  const matchedTrades: MatchedTradeData[] = matched.map(({ backtestIndex, actualIndex }) => {
    const btTrade = backtestTrades[backtestIndex];
    const actualTrade = scaledActualTrades[actualIndex];
    const { scaledBtPl, scaledActualPl } = calculateScaledPl(
      btTrade.pl,
      actualTrade.pl,
      btTrade.numContracts,
      actualTrade.numContracts,
      scaling,
    );

    return {
      date: formatDateKey(new Date(btTrade.dateOpened)),
      strategy: btTrade.strategy,
      ...(actualTrade.account !== undefined ? { account: actualTrade.account } : {}),
      timeOpened: truncateTimeToMinute(btTrade.timeOpened),
      // Total slippage = actual P/L - backtest P/L (after scaling)
      totalSlippage: scaledActualPl - scaledBtPl,
      openingVix: btTrade.openingVix,
      closingVix: btTrade.closingVix,
      gap: btTrade.gap,
      movement: btTrade.movement,
      hourOfDay: parseHourFromTime(btTrade.timeOpened),
      contracts: actualTrade.numContracts,
    };
  });

  // Malformed rows never match; count them with the unmatched totals so the
  // matched + unmatched accounting still spans every input row.
  const unmatchedBacktestCount = unmatchedBacktestIndices.length + unusableBacktest.length;
  const unmatchedActualCount = unmatchedActualIndices.length + unusableActual.length;

  return { matchedTrades, unmatchedBacktestCount, unmatchedActualCount };
}

/**
 * Get correlation interpretation string
 */
export function getCorrelationInterpretation(coeff: number): string {
  const abs = Math.abs(coeff);
  const direction = coeff >= 0 ? "positive" : "negative";
  if (abs >= 0.7) return `strong ${direction}`;
  if (abs >= 0.4) return `moderate ${direction}`;
  return `weak ${direction}`;
}

/**
 * Get confidence level based on sample size
 */
export function getConfidenceLevel(n: number): "low" | "moderate" | "high" {
  if (n < 10) return "low";
  if (n < 30) return "moderate";
  return "high";
}
