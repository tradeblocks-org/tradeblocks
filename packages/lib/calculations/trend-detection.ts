/**
 * Trend Detection via Linear Regression
 *
 * Provides OLS linear regression for detecting trends in period-segmented metrics.
 * Shared across period segmentation, walk-forward degradation, live alignment,
 * edge decay synthesis, and slippage trend analysis.
 *
 * Returns raw statistical outputs only -- no interpretive labels.
 * Direction is implicit in the slope sign; significance is conveyed via the
 * two-tailed Student's t p-value (df = n - 2) and the `thin` stability flag.
 */

import { studentTCDF } from "./statistical-utils.ts";

const THIN_TREND_MIN_PERIODS = 8;
const THIN_TREND_ALPHA = 0.05;

/**
 * Result of a linear regression on a single metric series.
 *
 * X-axis is implicit index (0, 1, 2, ...) representing chronological period order.
 * All values are unrounded -- rounding is the consumer's responsibility.
 */
export interface TrendResult {
  /** Raw OLS slope (change per period index) */
  slope: number;
  /** Y-intercept */
  intercept: number;
  /** Coefficient of determination (0-1). Higher = better linear fit. */
  rSquared: number;
  /** Two-tailed p-value for slope significance via Student's t-distribution (df = n - 2) */
  pValue: number;
  /** Standard error of the slope estimate */
  stderr: number;
  /** Number of data points used in the regression */
  sampleSize: number;
  /**
   * True when the trend rests on fewer than 8 periods or when dropping the single
   * most influential observation (highest Cook's distance, preserving original period
   * indices) flips the slope sign or significance at alpha = 0.05.
   */
  thin: boolean;
}

/**
 * Keyed trend results for multiple metrics.
 * Each key maps to a TrendResult or null (when insufficient data points).
 */
export interface TrendAnalysis {
  [metricName: string]: TrendResult | null;
}

interface OlsFit {
  slope: number;
  intercept: number;
  rSquared: number;
  pValue: number;
  stderr: number;
  mse: number;
  meanX: number;
  sumX2: number;
  residuals: number[];
}

function fitOLS(x: number[], y: number[]): OlsFit {
  const n = y.length;
  const meanX = x.reduce((a, b) => a + b, 0) / n;
  const meanY = y.reduce((a, b) => a + b, 0) / n;

  // OLS: slope = sum((xi-meanX)(yi-meanY)) / sum((xi-meanX)^2)
  let sumXY = 0;
  let sumX2 = 0;
  for (let i = 0; i < n; i++) {
    sumXY += (x[i] - meanX) * (y[i] - meanY);
    sumX2 += (x[i] - meanX) ** 2;
  }
  const slope = sumX2 > 0 ? sumXY / sumX2 : 0;
  const intercept = meanY - slope * meanX;

  // R-squared = 1 - SSres/SStot
  const residuals = y.map((yi, i) => yi - (slope * x[i] + intercept));
  const ssRes = residuals.reduce((sum, e) => sum + e * e, 0);
  const ssTot = y.reduce((sum, yi) => sum + (yi - meanY) ** 2, 0);
  const rSquared = ssTot > 0 ? 1 - ssRes / ssTot : 0;

  // Standard error, t-statistic, and exact two-tailed Student's t p-value (df = n - 2)
  const mse = n > 2 ? ssRes / (n - 2) : 0;
  const stderr = sumX2 > 0 ? Math.sqrt(mse / sumX2) : 0;
  const tStat = stderr > 0 ? slope / stderr : 0;
  // Use lower-tail evaluation 2 * F(-|t|, df) to avoid cancellation near 1 in far tails.
  // For n === 2 (df = 0) or perfect collinearity (stderr = 0), keep finite pValue = 1.
  const pValue = n > 2 && stderr > 0 ? 2 * studentTCDF(-Math.abs(tStat), n - 2) : 1;

  return { slope, intercept, rSquared, pValue, stderr, mse, meanX, sumX2, residuals };
}

function isThinTrend(x: number[], y: number[], fit: OlsFit): boolean {
  const n = y.length;
  if (n < THIN_TREND_MIN_PERIODS) return true;
  if (fit.mse === 0 || fit.sumX2 === 0) return false;

  // Find the single most influential observation by Cook's distance D_i,
  // tie-broken by largest slope shift |delta beta_i|, then lowest index.
  let mostInfluentialIndex = 0;
  let maxCooksD = -1;
  let maxDeltaSlope = -1;

  for (let i = 0; i < n; i++) {
    const dx = x[i] - fit.meanX;
    const leverage = 1 / n + (dx * dx) / fit.sumX2;
    const oneMinusH = 1 - leverage;
    if (oneMinusH <= 0) continue;

    const e = fit.residuals[i];
    const cooksD = ((e * e) / (2 * fit.mse)) * (leverage / (oneMinusH * oneMinusH));
    const deltaSlope = Math.abs((dx * e) / (fit.sumX2 * oneMinusH));

    if (cooksD > maxCooksD || (cooksD === maxCooksD && deltaSlope > maxDeltaSlope)) {
      maxCooksD = cooksD;
      maxDeltaSlope = deltaSlope;
      mostInfluentialIndex = i;
    }
  }

  // Leave-one-out OLS preserving original chronological period indices x_j = j
  const looX = x.filter((_, idx) => idx !== mostInfluentialIndex);
  const looY = y.filter((_, idx) => idx !== mostInfluentialIndex);
  const looFit = fitOLS(looX, looY);

  const signFlipped = Math.sign(looFit.slope) !== Math.sign(fit.slope);
  const significanceFlipped = fit.pValue < THIN_TREND_ALPHA !== looFit.pValue < THIN_TREND_ALPHA;

  return signFlipped || significanceFlipped;
}

/**
 * Ordinary Least Squares linear regression on an array of values.
 *
 * X-axis is the implicit index (0, 1, 2, ...) representing chronological order.
 * Computes OLS slope/intercept, R-squared via 1 - SSres/SStot, MSE = SSres/(n-2),
 * stderr = sqrt(MSE/sumX2), t-stat = slope/stderr, two-tailed p-value via Student's
 * t-distribution with df = n - 2, and a `thin` stability flag.
 *
 * @param y - Array of metric values in chronological order
 * @returns TrendResult or null if fewer than 2 data points
 */
export function linearRegression(y: number[]): TrendResult | null {
  const n = y.length;
  if (n < 2) return null;

  const x = y.map((_, i) => i);
  const fit = fitOLS(x, y);
  const thin = isThinTrend(x, y, fit);

  return {
    slope: fit.slope,
    intercept: fit.intercept,
    rSquared: fit.rSquared,
    pValue: fit.pValue,
    stderr: fit.stderr,
    sampleSize: n,
    thin,
  };
}

/**
 * Compute trend regressions for multiple metric series.
 *
 * Convenience function that runs linearRegression on each metric series
 * and returns keyed results. Metrics with fewer than 2 data points get null.
 *
 * @param metricSeries - Record mapping metric names to their value arrays
 * @returns TrendAnalysis with results keyed by metric name
 *
 * @example
 * ```typescript
 * const trends = computeTrends({
 *   winRate: [0.6, 0.55, 0.5, 0.45],
 *   profitFactor: [1.3, 1.1, 0.9, 0.8],
 * })
 * // trends.winRate.slope < 0  (declining win rate)
 * // trends.profitFactor.pValue  (significance of PF trend)
 * ```
 */
export function computeTrends(metricSeries: Record<string, number[]>): TrendAnalysis {
  const result: TrendAnalysis = {};
  for (const [metricName, values] of Object.entries(metricSeries)) {
    result[metricName] = linearRegression(values);
  }
  return result;
}
