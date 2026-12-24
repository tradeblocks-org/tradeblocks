import {
  BREAK_EVEN_TRIALS_MAX,
  expectedMaxSharpe,
  probabilisticSharpe,
  sharpeInference,
} from "@tradeblocks/lib";
import { describe, expect, it } from "@jest/globals";

// ---------------------------------------------------------------------------
// Synthetic series (no real trading data)
// ---------------------------------------------------------------------------

/** Deterministic, mildly skewed daily series; reference values from an independent numpy/scipy implementation. */
function referenceSeries(n: number): number[] {
  return Array.from(
    { length: n },
    (_, i) =>
      0.00045 +
      0.001 * Math.sin(i * 1.3) +
      0.0005 * Math.cos(i * 0.7) ** 3 -
      0.0015 * Math.max(0, Math.sin(i * 0.29)) ** 8,
  );
}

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

const TRIALS = [1, 10, 100, 140, 1000];

describe("sharpeInference reference values", () => {
  const r = sharpeInference(referenceSeries(250), { trials: [1, 10, 100, 1000] });

  it("matches an independent implementation (moments, PSR, DSR, SR0, MinTRL, break-even N)", () => {
    expect(r.observations).toBe(250);
    expect(r.sharpe).toBeCloseTo(0.27632309000127464, 12);
    expect(r.skew).toBeCloseTo(-0.18053545734355872, 12);
    expect(r.kurtosis).toBeCloseTo(2.2805642120352614, 12);
    expect(r.psr).toBeCloseTo(0.9999870472110188, 6);
    expect(r.dsr[1]).toBeCloseTo(0.9999870472110188, 6);
    expect(r.dsr[10]).toBeCloseTo(0.9964343790109429, 6);
    expect(r.dsr[100]).toBeCloseTo(0.9616496754880063, 6);
    expect(r.dsr[1000]).toBeCloseTo(0.8582641142119668, 6);
    expect(r.minTrl!).toBeCloseTo(39.06781836228664, 5); // TB normalQuantile is an approximation (~1e-9)
    expect(r.breakEvenTrials).toBe(145);
    expect(r.breakEvenTrialsCapped).toBe(false);
  });

  it("DSR units: SR0 is per observation (daily), from the daily trial-Sharpe variance 1/T", () => {
    expect(r.trialSharpeVariance).toBeCloseTo(1 / 250, 15);
    expect(r.expectedMaxSharpe[1]).toBe(0);
    expect(r.expectedMaxSharpe[10]).toBeCloseTo(0.09958634064169486, 6);
    expect(r.expectedMaxSharpe[100]).toBeCloseTo(0.1600493799185831, 6);
    expect(r.expectedMaxSharpe[1000]).toBeCloseTo(0.2058719608751497, 6);
    // An annualized SR0 (x sqrt(252)) would be ~2.5 here and fail every daily Sharpe.
    expect(r.expectedMaxSharpe[100] * Math.sqrt(252)).toBeGreaterThan(2);
    expect(r.dsr[100]).toBeGreaterThan(0.95);
  });

  it("takes a caller trial-Sharpe variance in daily units", () => {
    const v = sharpeInference(referenceSeries(250), { trials: [100], trialSharpeVariance: 0.002 });
    expect(v.expectedMaxSharpe[100]).toBeCloseTo(0.11317200186513214, 6);
    expect(v.dsr[100]).toBeCloseTo(0.9935009895403806, 6);
    expect(v.breakEvenTrials).toBe(6733);
  });
});

describe("seeded daily series: an overfit winner and noise", () => {
  it("overfit winner: excess PSR passes, DSR fails at N = 140", () => {
    const r = sharpeInference(seededSeries(1500, 1, 0.05), { trials: TRIALS });
    expect(r.sharpe).toBeCloseTo(0.05, 12);
    expect(r.psr).toBeGreaterThanOrEqual(0.95);
    expect(r.dsr[1]).toBeGreaterThan(0.95);
    expect(r.dsr[140]).toBeLessThanOrEqual(0.95);
    expect(r.breakEvenTrials).toBeGreaterThanOrEqual(1);
    expect(r.breakEvenTrials).toBeLessThan(140);
    expect(r.minTrl!).toBeLessThan(1500);
  });

  it("noise: PSR below 0.95, DSR fails at every N > 1, MinTRL far beyond the record", () => {
    const r = sharpeInference(seededSeries(1500, 2, 0.003), { trials: TRIALS });
    expect(r.sharpe).toBeCloseTo(0.003, 12);
    expect(r.psr).toBeLessThan(0.95);
    for (const n of TRIALS) expect(r.dsr[n]).toBeLessThan(0.95);
    expect(r.breakEvenTrials).toBe(0);
    expect(r.minTrl!).toBeGreaterThan(1500);
  });

  it("is deterministic for a seed", () => {
    expect(sharpeInference(seededSeries(1500, 1, 0.05), { trials: TRIALS })).toEqual(
      sharpeInference(seededSeries(1500, 1, 0.05), { trials: TRIALS }),
    );
  });
});

describe("sharpeInference edges", () => {
  it("MinTRL is null and break-even N is 0 for a negative Sharpe", () => {
    const r = sharpeInference(seededSeries(500, 3, -0.02), { trials: [1] });
    expect(r.minTrl).toBeNull();
    expect(r.breakEvenTrials).toBe(0);
  });

  it("caps the break-even N for a very strong series", () => {
    const r = sharpeInference(seededSeries(2000, 4, 0.5), { trials: [1] });
    expect(r.breakEvenTrials).toBe(BREAK_EVEN_TRIALS_MAX);
    expect(r.breakEvenTrialsCapped).toBe(true);
  });

  it("refuses a constant series, too few points, bad trials and bad variance", () => {
    expect(() => sharpeInference([0.01, 0.01, 0.01, 0.01], { trials: [1] })).toThrow(/constant/);
    expect(() => sharpeInference([0.01, 0.02], { trials: [1] })).toThrow(/at least 3/);
    expect(() => sharpeInference(referenceSeries(50), { trials: [0] })).toThrow(/integers >= 1/);
    expect(() => sharpeInference(referenceSeries(50), { trials: [2.5] })).toThrow(/integers >= 1/);
    expect(() => sharpeInference(referenceSeries(50), { trials: [] })).toThrow(/at least one/);
    expect(() =>
      sharpeInference(referenceSeries(50), { trials: [1], trialSharpeVariance: 0 }),
    ).toThrow(/positive/);
  });

  it("expectedMaxSharpe and probabilisticSharpe agree with the DSR definition", () => {
    const sr0 = expectedMaxSharpe(100, 1 / 250);
    const r = sharpeInference(referenceSeries(250), { trials: [100] });
    expect(probabilisticSharpe(r.sharpe, sr0, 250, r.skew, r.kurtosis)).toBeCloseTo(r.dsr[100], 12);
  });
});
