import { benchmarkAlpha, defaultHacLags } from "@tradeblocks/lib";
import { describe, expect, it } from "@jest/globals";

// ---------------------------------------------------------------------------
// Synthetic series (no real trading data); reference values from an
// independent numpy implementation of OLS + Newey-West (Bartlett, no
// small-sample correction).
// ---------------------------------------------------------------------------

const n = 300;
const idx = Array.from({ length: n }, (_, i) => i);
const underlying = idx.map((i) => 0.0005 + 0.01 * Math.sin(i * 0.9) + 0.004 * Math.cos(i * 2.1));
const riskFree = idx.map(() => 0.04 / 252);
const strategy = idx.map(
  (i) => 0.0002 + 0.3 * underlying[i] + 0.002 * Math.sin(i * 0.37) + 0.001 * Math.cos(i * 1.7) ** 3,
);

describe("benchmarkAlpha", () => {
  it("matches an independent OLS + Newey-West implementation (default lag)", () => {
    const r = benchmarkAlpha({ strategy, underlying, riskFree });
    expect(r.observations).toBe(300);
    expect(r.lags).toBe(5);
    expect(r.alpha.estimate).toBeCloseTo(0.00012078335313764755, 14);
    expect(r.alpha.se).toBeCloseTo(0.0001628615533651059, 12);
    expect(r.alpha.t).toBeCloseTo(0.7416320834597059, 9);
    expect(r.alpha.p).toBeCloseTo(0.45831027928575363, 6);
    expect(r.beta.estimate).toBeCloseTo(0.30059333507269637, 12);
    expect(r.beta.se).toBeCloseTo(0.012077322674225613, 10);
    expect(r.rSquared).toBeCloseTo(0.6952691611379513, 10);
    expect(r.weights.underlying).toBeCloseTo(0.30059333507269637, 12);
    expect(r.weights.tbill).toBeCloseTo(1 - 0.30059333507269637, 12);
    expect(r.alphaPositiveP).toBeCloseTo(r.alpha.p / 2, 6);
  });

  it("takes a caller lag", () => {
    const r = benchmarkAlpha({ strategy, underlying, riskFree, lags: 3 });
    expect(r.lags).toBe(3);
    expect(r.alpha.se).toBeCloseTo(0.0001496088065744166, 12);
    expect(r.beta.se).toBeCloseTo(0.013085164084487188, 10);
  });

  it("alpha is the mean excess over the beta-matched underlying + T-bill mix", () => {
    const r = benchmarkAlpha({ strategy, underlying, riskFree });
    const b = r.beta.estimate;
    const mix = idx.map((i) => riskFree[i] + b * (underlying[i] - riskFree[i]));
    const meanExcess = idx.reduce((s, i) => s + strategy[i] - mix[i], 0) / n;
    expect(r.alpha.estimate).toBeCloseTo(meanExcess, 15);
  });

  it("a pure beta position has no alpha", () => {
    const pure = idx.map((i) => riskFree[i] + 0.5 * (underlying[i] - riskFree[i]));
    const r = benchmarkAlpha({ strategy: pure, underlying, riskFree });
    expect(r.beta.estimate).toBeCloseTo(0.5, 12);
    expect(Math.abs(r.alpha.estimate)).toBeLessThan(1e-15);
  });

  it("default lag follows floor(4 (T/100)^(2/9))", () => {
    expect(defaultHacLags(100)).toBe(4);
    expect(defaultHacLags(1500)).toBe(7);
  });

  it("refuses mismatched lengths, short series, bad lags and a constant underlying", () => {
    expect(() => benchmarkAlpha({ strategy, underlying: underlying.slice(1), riskFree })).toThrow(
      /lengths differ/,
    );
    expect(() =>
      benchmarkAlpha({
        strategy: strategy.slice(0, 5),
        underlying: underlying.slice(0, 5),
        riskFree: riskFree.slice(0, 5),
      }),
    ).toThrow(/at least 10/);
    expect(() => benchmarkAlpha({ strategy, underlying, riskFree, lags: -1 })).toThrow(/lags/);
    expect(() => benchmarkAlpha({ strategy, underlying: riskFree, riskFree })).toThrow(/constant/);
  });
});
