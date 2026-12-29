import { tradeInference, type TradeInferenceTrade } from "@tradeblocks/lib";
import { describe, expect, it } from "@jest/globals";

// ---------------------------------------------------------------------------
// Synthetic trades (no real trading data)
// ---------------------------------------------------------------------------

const date = (from: string, days: number): string =>
  new Date(Date.parse(from) + days * 86_400_000).toISOString().slice(0, 10);

/** `n` weekly entries with net P&L `pl(i)`, each closed `hold` days later. */
function weekly(n: number, pl: (i: number) => number, hold = 0): TradeInferenceTrade[] {
  return Array.from({ length: n }, (_, i) => ({
    openDate: date("2018-01-05", 7 * i),
    openTime: "10:00:00",
    closeDate: date("2018-01-05", 7 * i + hold),
    netPl: pl(i),
  }));
}

/** Seeded uniform draws in (0, 1). */
function uniform(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
}

/** Seeded normal draws. */
function normal(seed: number): () => number {
  const u = uniform(seed);
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

const wave = (i: number) => 100 * Math.sin(i * 2.4) + 60 * Math.cos(i * 5.1);

describe("entries and blocks", () => {
  it("counts rows with the same open date and time as one entry", () => {
    const row = (openTime: string, closeDate: string, netPl: number) => ({
      openDate: "2024-01-08",
      openTime,
      closeDate,
      netPl,
    });
    const r = tradeInference([
      row("10:00:00", "2024-01-08", 50),
      row("10:00:00", "2024-01-09", -80),
      row("11:00:00", "2024-01-08", 10),
    ]);
    expect(r.entries).toBe(2);
    expect(r.entryDays).toBe(1);
    expect(r.closingDays).toBe(2);
    expect(r.netPl).toBe(-20);
    expect(r.meanPerEntry).toBe(-10);
  });

  it("makes blocks of at least 4 entry days, twice the overlap of the longest trade", () => {
    expect(tradeInference(weekly(50, wave)).blockEntryDays).toBe(4);
    expect(tradeInference(weekly(50, wave, 28)).blockEntryDays).toBe(10);
  });

  it("does not depend on the order of the rows", () => {
    const trades = weekly(100, wave);
    expect(tradeInference([...trades].reverse())).toEqual(tradeInference(trades));
  });
});

describe("interval", () => {
  it("matches the normal theory for independent trades", () => {
    const z = normal(7);
    const trades = weekly(400, () => 20 + 100 * z());
    const r = tradeInference(trades);
    const sd = Math.sqrt(trades.reduce((s, t) => s + (t.netPl - r.meanPerEntry) ** 2, 0) / 400);
    const width = (2 * 1.96 * sd) / Math.sqrt(400);
    expect(Math.abs((r.ci.high! - r.ci.low!) / width - 1)).toBeLessThan(0.25);
    expect(r.ci.low!).toBeLessThan(r.meanPerEntry);
    expect(r.ci.high!).toBeGreaterThan(r.meanPerEntry);
  });

  it("holds the true mean in about 95 % of records", () => {
    const z = normal(11);
    let held = 0;
    for (let k = 0; k < 200; k++) {
      const { ci } = tradeInference(
        weekly(120, () => 20 + 100 * z()),
        { resamples: 500, seed: k },
      );
      if (ci.low! < 20 && ci.high! > 20) held++;
    }
    expect(held / 200).toBeGreaterThan(0.88);
    expect(held / 200).toBeLessThan(0.99);
  });

  it("is wider when overlapping trades move together", () => {
    let alone = 0;
    let overlapping = 0;
    for (let k = 1; k <= 10; k++) {
      const u = uniform(k);
      const group = Array.from({ length: 25 }, () => 200 * u() - 60);
      const pl = (i: number) => group[Math.floor(i / 8)];
      const width = (hold: number) => {
        const { ci } = tradeInference(weekly(200, pl, hold), { resamples: 500 });
        return ci.high! - ci.low!;
      };
      alone += width(0);
      overlapping += width(49);
    }
    expect(overlapping).toBeGreaterThan(1.1 * alone);
  });

  it("follows ciLevel and is identical on a rerun with the same seed", () => {
    const trades = weekly(200, wave);
    const a = tradeInference(trades);
    const b = tradeInference(trades, { ciLevel: 0.8 });
    expect(b.ci.high! - b.ci.low!).toBeLessThan(a.ci.high! - a.ci.low!);
    expect(tradeInference(trades)).toEqual(a);
    expect(tradeInference(trades, { seed: 1 }).ci).not.toEqual(a.ci);
  });
});

describe("trend", () => {
  const line = (from: number, to: number) =>
    tradeInference(weekly(300, (i) => from + ((to - from) * i) / 299 + wave(i))).trend!;

  it("finds a fall to below zero, with its slope and end", () => {
    const t = line(120, -60);
    expect(Math.abs(t.slopePerYear - -180 / ((299 * 7) / 365.25))).toBeLessThan(5);
    expect(Math.abs(t.endOfLine - -60)).toBeLessThan(15);
    expect(t.pValue).toBeLessThan(0.05);
  });

  it("is two-sided and quiet without a trend", () => {
    const up = line(-60, 120);
    expect(up.slopePerYear).toBeGreaterThan(0);
    expect(up.pValue).toBeLessThan(0.05);
    expect(line(40, 40).pValue).toBeGreaterThan(0.2);
  });

  it("raises a false alarm at about the nominal rate", () => {
    const z = normal(3);
    let alarms = 0;
    for (let k = 0; k < 200; k++) {
      const { trend } = tradeInference(
        weekly(120, () => 20 + 100 * z()),
        { resamples: 300, seed: k },
      );
      if (trend!.pValue < 0.1) alarms++;
    }
    expect(alarms / 200).toBeGreaterThan(0.04);
    expect(alarms / 200).toBeLessThan(0.19);
  });
});

describe("refusals", () => {
  it("gives no interval and no trend under 8 blocks", () => {
    const r = tradeInference(weekly(31, wave));
    expect(r.status).toBe("underpowered");
    expect(r.minEntryDays).toBe(32);
    expect(r.ci).toEqual({ level: 0.95, low: null, high: null });
    expect(r.trend).toBeNull();
    expect(tradeInference(weekly(32, wave)).status).toBe("resolved");
  });

  it("refuses no trades, a P&L that is no number, a bad date and bad options", () => {
    expect(() => tradeInference([])).toThrow(/at least one trade/);
    expect(() => tradeInference(weekly(5, () => NaN))).toThrow(/finite number/);
    expect(() => tradeInference([{ ...weekly(1, wave)[0], closeDate: "Jan 5" }])).toThrow(
      /not a calendar date/,
    );
    expect(() => tradeInference(weekly(5, wave), { ciLevel: 1 })).toThrow(/ciLevel/);
    expect(() => tradeInference(weekly(5, wave), { resamples: 0 })).toThrow(/resamples/);
  });
});
