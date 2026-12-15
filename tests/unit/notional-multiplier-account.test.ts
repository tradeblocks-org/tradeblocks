import {
  analyzeLiveAlignment,
  applyAccountFilter,
  applyNotionalMultiplier,
  calculateScaledPl,
  matchTrades,
  resolveNotionalMultiplier,
  synthesizeEdgeDecay,
  validateNotionalMultiplierConfig,
} from "@tradeblocks/lib";
import type { ReportingTrade, Trade, LiveAlignmentResult } from "@tradeblocks/lib";

function makeTrade(overrides: Partial<Trade> = {}): Trade {
  return {
    dateOpened: new Date(2025, 0, 2),
    timeOpened: "09:35:00",
    openingPrice: 6000,
    closingPrice: 6010,
    legs: "SPX 5950P/5900P",
    premium: 15,
    pl: 500,
    numContracts: 1,
    fundsAtClose: 100500,
    marginReq: 5000,
    strategy: "XSP-IC",
    openingCommissionsFees: 0,
    closingCommissionsFees: 0,
    openingShortLongRatio: 1,
    ...overrides,
  };
}

function makeReportingTrade(overrides: Partial<ReportingTrade> = {}): ReportingTrade {
  return {
    strategy: "XSP-IC",
    account: "Tastytrade",
    dateOpened: new Date(2025, 0, 2),
    timeOpened: "09:35:00",
    openingPrice: 600,
    closingPrice: 601,
    legs: "XSP 595P/590P",
    initialPremium: 1.5,
    avgClosingCost: 1.0,
    numContracts: 1,
    pl: 50,
    ...overrides,
  };
}

describe("notionalMultiplier helpers", () => {
  it("returns original array reference when multiplier is omitted or 1", () => {
    const trades = [makeReportingTrade()];
    expect(applyNotionalMultiplier(trades, undefined)).toBe(trades);
    expect(applyNotionalMultiplier(trades, 1)).toBe(trades);
    expect(applyNotionalMultiplier(trades, { "XSP-IC": 1 })).toBe(trades);
  });

  it("scales live dollar and price fields by 10x for XSP vs SPX while keeping contract count intact", () => {
    const raw = [
      makeReportingTrade({
        pl: 50,
        openingPrice: 600,
        closingPrice: 601,
        initialPremium: 1.5,
        avgClosingCost: 1.0,
        numContracts: 2,
      }),
    ];
    const scaled = applyNotionalMultiplier(raw, 10);
    expect(scaled).toHaveLength(1);
    expect(scaled[0].pl).toBeCloseTo(500);
    expect(scaled[0].openingPrice).toBeCloseTo(6000);
    expect(scaled[0].closingPrice).toBeCloseTo(6010);
    expect(scaled[0].initialPremium).toBeCloseTo(15);
    expect(scaled[0].avgClosingCost).toBeCloseTo(10);
    expect(scaled[0].numContracts).toBe(2);
    expect(scaled[0].account).toBe("Tastytrade");
    // Original trade is not mutated
    expect(raw[0].pl).toBe(50);
  });

  it("supports per-strategy multiplier maps with case-insensitive lookup and wildcard fallback", () => {
    const config = { "xsp-ic": 10, "SPX-DC": 1, "*": 2 };
    expect(resolveNotionalMultiplier("XSP-IC", config)).toBe(10);
    expect(resolveNotionalMultiplier("SPX-DC", config)).toBe(1);
    expect(resolveNotionalMultiplier("Other", config)).toBe(2);
    expect(resolveNotionalMultiplier("Other", { "XSP-IC": 10 })).toBe(1);
  });

  it("rejects non-finite or non-positive notionalMultiplier values", () => {
    for (const bad of [
      0,
      -1,
      -10,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() => validateNotionalMultiplierConfig(bad)).toThrow(/finite positive number/);
      expect(() => validateNotionalMultiplierConfig({ "XSP-IC": bad })).toThrow(
        /finite positive number/,
      );
      expect(() => calculateScaledPl(500, 50, 1, 1, "raw", bad)).toThrow(/finite positive number/);
    }
  });
});

describe("applyAccountFilter", () => {
  it("filters reporting trades case-insensitively and preserves all when omitted", () => {
    const trades = [
      makeReportingTrade({ account: "Tastytrade" }),
      makeReportingTrade({ account: "Schwab" }),
      makeReportingTrade({ account: undefined }),
    ];
    expect(applyAccountFilter(trades)).toHaveLength(3);
    expect(applyAccountFilter(trades, "tastytrade")).toHaveLength(1);
    expect(applyAccountFilter(trades, " SCHWAB ")).toHaveLength(1);
    expect(applyAccountFilter(trades, "IBKR")).toHaveLength(0);
  });
});

describe("matchTrades & analyzeLiveAlignment with 10x XSP fixture", () => {
  it("aligns 10x XSP live P/L to SPX backtest under raw, perContract, and toReported", () => {
    const bt = [makeTrade({ pl: 5000, numContracts: 10 })];
    const live = [makeReportingTrade({ pl: 100, numContracts: 2, account: "Tastytrade" })];

    const toReportedUnscaled = matchTrades(bt, live, "toReported");
    expect(toReportedUnscaled.matchedTrades[0].totalSlippage).toBeCloseTo(-900);
    expect(toReportedUnscaled.matchedTrades[0].account).toBe("Tastytrade");

    const toReportedScaled = matchTrades(bt, live, "toReported", 10);
    expect(toReportedScaled.matchedTrades[0].totalSlippage).toBeCloseTo(0);

    const perContractScaled = matchTrades(bt, live, "perContract", 10);
    expect(perContractScaled.matchedTrades[0].totalSlippage).toBeCloseTo(0);

    const rawScaled = matchTrades(
      [makeTrade({ pl: 500, numContracts: 1 })],
      [makeReportingTrade({ pl: 50, numContracts: 1, account: undefined })],
      "raw",
      10,
    );
    expect(rawScaled.matchedTrades[0].totalSlippage).toBeCloseTo(0);
    expect("account" in rawScaled.matchedTrades[0]).toBe(false);
  });

  it("produces 1.0 execution efficiency on 10x XSP fixture and byte-identical JSON when unset or 1", () => {
    const bt: Trade[] = [];
    const live: ReportingTrade[] = [];
    for (let i = 0; i < 12; i++) {
      const date = new Date(2025, 0, 2 + i);
      bt.push(makeTrade({ dateOpened: date, pl: 500 + i * 10, numContracts: 1 }));
      live.push(makeReportingTrade({ dateOpened: date, pl: (500 + i * 10) / 10, numContracts: 1 }));
    }

    const baseline = analyzeLiveAlignment(bt, live);
    const explicitOne = analyzeLiveAlignment(bt, live, { notionalMultiplier: 1 });
    expect(JSON.stringify(explicitOne)).toBe(JSON.stringify(baseline));
    expect((baseline as LiveAlignmentResult).executionEfficiency.overallEfficiency).toBeCloseTo(
      0.1,
    );

    const scaled = analyzeLiveAlignment(bt, live, {
      notionalMultiplier: 10,
    }) as LiveAlignmentResult;
    expect(scaled.available).toBe(true);
    expect(scaled.executionEfficiency.overallEfficiency).toBeCloseTo(1.0);
    expect(scaled.executionEfficiency.byStrategy[0].perContractGap).toBeCloseTo(0);

    // Spock oo-analysis-method/v4 invariant: synthesizeEdgeDecay(trades, undefined) is byte-identical
    const decayBaseline = synthesizeEdgeDecay(bt, undefined);
    const decayEmptyOpts = synthesizeEdgeDecay(bt, undefined, {});
    const decayOne = synthesizeEdgeDecay(bt, undefined, { notionalMultiplier: 1 });
    expect(JSON.stringify(decayEmptyOpts)).toBe(JSON.stringify(decayBaseline));
    expect(JSON.stringify(decayOne)).toBe(JSON.stringify(decayBaseline));
  });
});
