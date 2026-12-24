/**
 * Sharpe inference on one daily return series: the Probabilistic Sharpe Ratio
 * (PSR), the Deflated Sharpe Ratio (DSR) at given trial counts, the expected
 * maximum Sharpe of N unskilled trials, the break-even trial count and the
 * Minimum Track Record Length (MinTRL).
 *
 * References: Bailey & Lopez de Prado, "The Sharpe Ratio Efficient Frontier"
 * (2012, PSR and MinTRL) and "The Deflated Sharpe Ratio" (2014, DSR).
 *
 * Every Sharpe here is per observation (daily for a daily series), never
 * annualized: the benchmark Sharpe SR0 of the DSR is in the same unit as the
 * series' own Sharpe, so the trial-Sharpe variance must be given per
 * observation too.
 */

import { normalCDF, normalQuantile } from "./statistical-utils.ts";

/** Euler-Mascheroni constant (expected maximum of N standard normals). */
const EULER_GAMMA = 0.5772156649015329;

/** Largest trial count the break-even search looks at. */
export const BREAK_EVEN_TRIALS_MAX = 1_000_000_000;

export interface SharpeInferenceOptions {
  /** Trial counts N for the DSR and the expected maximum Sharpe (integers >= 1). */
  trials: number[];
  /**
   * Variance of the Sharpe ratios across the trials, per observation (daily
   * units for a daily series). Default 1/T, the variance of a Sharpe estimate
   * under the null after T observations.
   */
  trialSharpeVariance?: number;
  /** Confidence for the break-even N and MinTRL, in (0, 1). Default 0.95. */
  confidence?: number;
}

export interface SharpeInferenceResult {
  observations: number;
  mean: number;
  /** Sample standard deviation (n - 1). */
  sd: number;
  /** mean / sd, per observation. */
  sharpe: number;
  /** Sample skewness (population moments). */
  skew: number;
  /** Sample kurtosis, not excess (a normal series gives 3). */
  kurtosis: number;
  /** PSR against a benchmark Sharpe of 0. */
  psr: number;
  /** DSR per trial count N: the PSR against expectedMaxSharpe[N]. */
  dsr: Record<string, number>;
  /** Expected maximum Sharpe of N trials without skill (SR0), per observation; 0 for N = 1. */
  expectedMaxSharpe: Record<string, number>;
  /**
   * Largest N whose DSR still exceeds the confidence; 0 when even N = 1 does
   * not. Capped at BREAK_EVEN_TRIALS_MAX (see breakEvenTrialsCapped).
   */
  breakEvenTrials: number;
  breakEvenTrialsCapped: boolean;
  /** Observations needed for PSR(0) to reach the confidence; null when the Sharpe is not positive. */
  minTrl: number | null;
  trialSharpeVariance: number;
  confidence: number;
}

/** Expected maximum Sharpe of `trials` unskilled trials whose Sharpes have variance `variance`. */
export function expectedMaxSharpe(trials: number, variance: number): number {
  if (!Number.isInteger(trials) || trials < 1) {
    throw new Error(`trials must be an integer >= 1, got ${trials}`);
  }
  if (trials === 1) return 0;
  const sd = Math.sqrt(variance);
  return (
    sd *
    ((1 - EULER_GAMMA) * normalQuantile(1 - 1 / trials) +
      EULER_GAMMA * normalQuantile(1 - 1 / (trials * Math.E)))
  );
}

/**
 * PSR of an observed Sharpe against the benchmark `benchmarkSharpe`, given the
 * series' skewness and (non-excess) kurtosis over `observations` points.
 */
export function probabilisticSharpe(
  sharpe: number,
  benchmarkSharpe: number,
  observations: number,
  skew: number,
  kurtosis: number,
): number {
  const denominator = 1 - skew * sharpe + ((kurtosis - 1) / 4) * sharpe * sharpe;
  if (!(denominator > 0)) {
    throw new Error(
      `PSR undefined: 1 - skew*SR + (kurtosis-1)/4*SR^2 = ${denominator} is not positive ` +
        `(SR ${sharpe}, skew ${skew}, kurtosis ${kurtosis})`,
    );
  }
  return normalCDF(
    ((sharpe - benchmarkSharpe) * Math.sqrt(observations - 1)) / Math.sqrt(denominator),
  );
}

/** PSR, DSR, expected maximum Sharpe, break-even N and MinTRL of one return series. */
export function sharpeInference(
  returns: number[],
  options: SharpeInferenceOptions,
): SharpeInferenceResult {
  const n = returns.length;
  if (n < 3) throw new Error(`Sharpe inference needs at least 3 observations, got ${n}`);
  if (returns.some((r) => !Number.isFinite(r))) throw new Error("returns must all be finite");
  const confidence = options.confidence ?? 0.95;
  if (!(confidence > 0 && confidence < 1))
    throw new Error(`confidence must be in (0, 1), got ${confidence}`);
  const trials = [...new Set(options.trials)].sort((a, b) => a - b);
  if (trials.length === 0) throw new Error("trials must name at least one trial count");
  for (const t of trials) {
    if (!Number.isInteger(t) || t < 1) throw new Error(`trials must be integers >= 1, got ${t}`);
  }
  const variance = options.trialSharpeVariance ?? 1 / n;
  if (!(variance > 0) || !Number.isFinite(variance)) {
    throw new Error(`trialSharpeVariance must be a positive number, got ${variance}`);
  }

  const mean = returns.reduce((s, r) => s + r, 0) / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const r of returns) {
    const d = r - mean;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  if (!(m2 > 0)) throw new Error("the return series is constant: its Sharpe is undefined");
  const sd = Math.sqrt(m2 / (n - 1));
  const popVar = m2 / n;
  const skew = m3 / n / Math.pow(popVar, 1.5);
  const kurtosis = m4 / n / (popVar * popVar);
  const sharpe = mean / sd;

  const psrAt = (benchmark: number) => probabilisticSharpe(sharpe, benchmark, n, skew, kurtosis);
  const dsr: Record<string, number> = {};
  const sr0: Record<string, number> = {};
  for (const t of trials) {
    sr0[t] = expectedMaxSharpe(t, variance);
    dsr[t] = psrAt(sr0[t]);
  }

  // DSR falls as N grows (SR0 rises), so the break-even N is a bisection.
  const passes = (t: number) => psrAt(expectedMaxSharpe(t, variance)) > confidence;
  let breakEvenTrials = 0;
  let breakEvenTrialsCapped = false;
  if (passes(1)) {
    if (passes(BREAK_EVEN_TRIALS_MAX)) {
      breakEvenTrials = BREAK_EVEN_TRIALS_MAX;
      breakEvenTrialsCapped = true;
    } else {
      let lo = 1;
      let hi = BREAK_EVEN_TRIALS_MAX;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (passes(mid)) lo = mid;
        else hi = mid;
      }
      breakEvenTrials = lo;
    }
  }

  const z = normalQuantile(confidence);
  const minTrl =
    sharpe > 0
      ? 1 + (1 - skew * sharpe + ((kurtosis - 1) / 4) * sharpe * sharpe) * Math.pow(z / sharpe, 2)
      : null;

  return {
    observations: n,
    mean,
    sd,
    sharpe,
    skew,
    kurtosis,
    psr: psrAt(0),
    dsr,
    expectedMaxSharpe: sr0,
    breakEvenTrials,
    breakEvenTrialsCapped,
    minTrl,
    trialSharpeVariance: variance,
    confidence,
  };
}
