/**
 * CAPM alpha against a beta-matched benchmark with Newey-West (HAC) errors.
 *
 * Regression on daily excess returns over the risk-free rate:
 *   strategy_t - rf_t = alpha + beta * (underlying_t - rf_t) + e_t
 * The beta-matched benchmark holds beta in the underlying and 1 - beta in
 * T-bills: benchmark_t = rf_t + beta * (underlying_t - rf_t). Its mean excess
 * over the strategy is exactly the OLS alpha.
 *
 * Standard errors: Newey & West (1987), Bartlett weights 1 - l/(L+1), no
 * small-sample correction. Default lag L = floor(4 * (T/100)^(2/9))
 * (Newey & West 1994). p-values use the normal distribution.
 */

import { normalCDF } from "./statistical-utils.ts";

export interface BenchmarkAlphaInput {
  /** Daily strategy returns. */
  strategy: number[];
  /** Daily underlying returns, same days. */
  underlying: number[];
  /** Daily risk-free returns, same days. */
  riskFree: number[];
  /** HAC lag; default floor(4 * (T/100)^(2/9)). */
  lags?: number;
}

export interface CoefficientInference {
  estimate: number;
  /** HAC standard error. */
  se: number;
  t: number;
  /** Two-sided p-value. */
  p: number;
}

export interface BenchmarkAlphaResult {
  observations: number;
  /** Daily alpha (mean daily excess over the beta-matched benchmark). */
  alpha: CoefficientInference;
  /** One-sided p-value of alpha > 0. */
  alphaPositiveP: number;
  beta: CoefficientInference;
  rSquared: number;
  lags: number;
  /** Benchmark weights: beta in the underlying, 1 - beta in T-bills. */
  weights: { underlying: number; tbill: number };
}

export function defaultHacLags(observations: number): number {
  return Math.floor(4 * Math.pow(observations / 100, 2 / 9));
}

export function benchmarkAlpha(input: BenchmarkAlphaInput): BenchmarkAlphaResult {
  const { strategy, underlying, riskFree } = input;
  const n = strategy.length;
  if (underlying.length !== n || riskFree.length !== n) {
    throw new Error(
      `series lengths differ: strategy ${n}, underlying ${underlying.length}, riskFree ${riskFree.length}`,
    );
  }
  if (n < 10) throw new Error(`benchmark alpha needs at least 10 observations, got ${n}`);
  for (const [name, s] of [
    ["strategy", strategy],
    ["underlying", underlying],
    ["riskFree", riskFree],
  ] as const) {
    if (s.some((v) => !Number.isFinite(v))) throw new Error(`${name} returns must all be finite`);
  }
  const lags = input.lags ?? defaultHacLags(n);
  if (!Number.isInteger(lags) || lags < 0 || lags >= n) {
    throw new Error(`lags must be an integer in [0, ${n - 1}], got ${lags}`);
  }

  const y = strategy.map((r, i) => r - riskFree[i]);
  const x = underlying.map((r, i) => r - riskFree[i]);
  const xMean = x.reduce((s, v) => s + v, 0) / n;
  const yMean = y.reduce((s, v) => s + v, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (x[i] - xMean) ** 2;
    sxy += (x[i] - xMean) * (y[i] - yMean);
    syy += (y[i] - yMean) ** 2;
  }
  if (!(sxx > 0)) throw new Error("the underlying's excess return is constant: beta is undefined");
  const beta = sxy / sxx;
  const alpha = yMean - beta * xMean;
  const u = y.map((v, i) => v - alpha - beta * x[i]);
  const sse = u.reduce((s, v) => s + v * v, 0);
  const rSquared = syy > 0 ? 1 - sse / syy : 0;

  // Meat S = sum_t u_t^2 X_t X_t' + sum_l w_l sum_t u_t u_{t-l} (X_t X_{t-l}' + X_{t-l} X_t'), X_t = (1, x_t).
  let s00 = 0;
  let s01 = 0;
  let s11 = 0;
  for (let t = 0; t < n; t++) {
    const uu = u[t] * u[t];
    s00 += uu;
    s01 += uu * x[t];
    s11 += uu * x[t] * x[t];
  }
  for (let l = 1; l <= lags; l++) {
    const w = 1 - l / (lags + 1);
    for (let t = l; t < n; t++) {
      const uu = u[t] * u[t - l];
      s00 += w * 2 * uu;
      s01 += w * uu * (x[t] + x[t - l]);
      s11 += w * 2 * uu * x[t] * x[t - l];
    }
  }
  // Bread (X'X)^-1 for X = [1, x].
  const sx = x.reduce((s, v) => s + v, 0);
  const sx2 = x.reduce((s, v) => s + v * v, 0);
  const det = n * sx2 - sx * sx;
  const b00 = sx2 / det;
  const b01 = -sx / det;
  const b11 = n / det;
  // V = B S B.
  const m00 = b00 * s00 + b01 * s01;
  const m01 = b00 * s01 + b01 * s11;
  const m10 = b01 * s00 + b11 * s01;
  const m11 = b01 * s01 + b11 * s11;
  const vAlpha = m00 * b00 + m01 * b01;
  const vBeta = m10 * b01 + m11 * b11;

  const inference = (estimate: number, variance: number): CoefficientInference => {
    const se = Math.sqrt(Math.max(variance, 0));
    const t = se > 0 ? estimate / se : 0;
    return { estimate, se, t, p: se > 0 ? 2 * (1 - normalCDF(Math.abs(t))) : 1 };
  };
  const a = inference(alpha, vAlpha);
  return {
    observations: n,
    alpha: a,
    alphaPositiveP: a.se > 0 ? 1 - normalCDF(a.t) : 1,
    beta: inference(beta, vBeta),
    rSquared,
    lags,
    weights: { underlying: beta, tbill: 1 - beta },
  };
}
