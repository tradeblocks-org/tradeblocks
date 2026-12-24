import {
  parseLegsString,
  buildOccTicker,
  computeStrategyPnlPath,
  computeReplayMfeMae,
  resolveOODateRange,
  markPrice,
  isUsableQuote,
  NO_BID_MAX_ASK,
  usableLegQuotes,
  quoteMinuteTiming,
  unknownQuotesAreMinuteStart,
  SESSION_OPEN_CUTOFF,
  isPossibleSpxAmMonthlyExpiry,
  spxPmSeries,
  chooseLegQuotes,
  ooLegOccTicker,
  type ReplayLeg,
  type PnlPoint,
  type BarRow,
} from "../../src/test-exports.ts";
import type { QuoteRow } from "../../src/market/stores/types.ts";

describe("isPossibleSpxAmMonthlyExpiry", () => {
  it("is true on the third Friday and false on other Fridays", () => {
    expect(isPossibleSpxAmMonthlyExpiry("2025-01-17")).toBe(true);
    expect(isPossibleSpxAmMonthlyExpiry("2025-01-10")).toBe(false);
    expect(isPossibleSpxAmMonthlyExpiry("2025-01-24")).toBe(false);
    // Month that starts on a Friday: the third Friday is the 15th.
    expect(isPossibleSpxAmMonthlyExpiry("2025-08-15")).toBe(true);
    expect(isPossibleSpxAmMonthlyExpiry("2025-08-08")).toBe(false);
  });

  it("moves to the Thursday only when the third Friday is an exchange holiday", () => {
    expect(isPossibleSpxAmMonthlyExpiry("2025-01-16")).toBe(false);
    // Good Friday 2025-04-18 and Juneteenth 2026-06-19 close the third Friday.
    expect(isPossibleSpxAmMonthlyExpiry("2025-04-17")).toBe(true);
    expect(isPossibleSpxAmMonthlyExpiry("2026-06-18")).toBe(true);
  });

  it("counts the Thursday as possible outside the bundled XNYS calendar", () => {
    expect(isPossibleSpxAmMonthlyExpiry("2021-01-14")).toBe(true);
    expect(isPossibleSpxAmMonthlyExpiry("2021-01-13")).toBe(false);
  });
});

describe("spxPmSeries", () => {
  it("names the SPXW contract for an SPX-root PM-series expiry", () => {
    expect(spxPmSeries("SPX250124P05900000")).toEqual({
      kind: "pm-series",
      occTicker: "SPXW250124P05900000",
    });
  });

  it("marks a possible AM-settled monthly expiry", () => {
    expect(spxPmSeries("SPX250117P05900000")).toEqual({
      kind: "am-monthly",
      occTicker: "SPXW250117P05900000",
      expiry: "2025-01-17",
    });
  });

  it("leaves every other root alone", () => {
    for (const occ of ["SPXW250124P05900000", "SPY250117C00470000", "NDX250124P20000000"]) {
      expect(spxPmSeries(occ)).toEqual({ kind: "not-spx" });
    }
  });
});

describe("ooLegOccTicker", () => {
  it("names SPXW for an SPX leg on a possible AM-settled monthly expiry", () => {
    expect(ooLegOccTicker("SPX", "2025-01-17", "P", 5900)).toBe("SPXW250117P05900000");
    // Thursday before Good Friday 2025-04-18, an exchange holiday.
    expect(ooLegOccTicker("SPX", "2025-04-17", "C", 5300)).toBe("SPXW250417C05300000");
  });

  it("leaves every other leg as buildOccTicker builds it", () => {
    expect(ooLegOccTicker("SPX", "2025-01-24", "P", 5900)).toBe("SPX250124P05900000");
    expect(ooLegOccTicker("SPXW", "2025-01-17", "P", 5900)).toBe("SPXW250117P05900000");
    expect(ooLegOccTicker("SPY", "2025-01-17", "C", 470)).toBe("SPY250117C00470000");
    expect(ooLegOccTicker("NDX", "2025-01-17", "P", 20000)).toBe("NDX250117P20000000");
  });
});

describe("chooseLegQuotes", () => {
  const quote = (occ_ticker: string, time: string, bid: number, ask: number): QuoteRow => ({
    occ_ticker,
    timestamp: `2025-01-17 ${time}`,
    bid,
    ask,
  });

  it("replays the leg's own ticker whenever it has a usable quote", () => {
    const own = [quote("SPX250124P05900000", "09:40", 5, 5.2)];
    const result = chooseLegQuotes(
      "SPX250124P05900000",
      new Map([
        ["SPX250124P05900000", own],
        ["SPXW250124P05900000", [quote("SPXW250124P05900000", "09:40", 6, 6.2)]],
      ]),
    );
    expect(result).toEqual({ occTicker: "SPX250124P05900000", quotes: own });
  });

  it("falls back to the SPXW contract on a PM-series expiry, usable rows only", () => {
    const usable = quote("SPXW250124P05900000", "09:40", 5, 5.2);
    const result = chooseLegQuotes(
      "SPX250124P05900000",
      new Map([
        [
          "SPXW250124P05900000",
          [
            quote("SPXW250124P05900000", "09:31", 4, 4.2),
            quote("SPXW250124P05900000", "09:35", 0, 5.2),
            usable,
          ],
        ],
      ]),
    );
    expect(result).toEqual({ occTicker: "SPXW250124P05900000", quotes: [usable] });
  });

  it("names both tickers when neither has a usable quote", () => {
    const result = chooseLegQuotes(
      "SPX250124P05900000",
      new Map([["SPX250124P05900000", [quote("SPX250124P05900000", "09:40", 0, 0)]]]),
    );
    expect(result).toEqual({
      unavailable:
        "SPX250124P05900000: 1 quote rows, none usable (bid and ask must both be positive, " +
        "or bid 0 with ask at most 0.1, at or after 09:32 ET); SPXW250124P05900000, the PM-settled contract listed for that " +
        "expiration: no quote rows in the local cache",
    });
  });

  it("never substitutes SPXW on a possible AM-settled monthly expiry", () => {
    const result = chooseLegQuotes(
      "SPX250117P05900000",
      new Map([["SPXW250117P05900000", [quote("SPXW250117P05900000", "09:40", 5, 5.2)]]]),
    );
    expect(result).toEqual({
      unavailable:
        "SPX250117P05900000: no quote rows in the local cache; 2025-01-17 is the AM-settled " +
        "SPX monthly expiration, so the PM-settled SPXW250117P05900000 is a different contract " +
        'and is not substituted (replay explicit legs with ticker "SPXW" if that is the contract traded)',
    });
  });

  it("names a missing leg on any other root", () => {
    expect(chooseLegQuotes("SPY250117C00475000", new Map())).toEqual({
      unavailable: "SPY250117C00475000: no quote rows in the local cache",
    });
  });
});

describe("markPrice", () => {
  it("returns bid/ask midpoint when both are positive and well-formed", () => {
    expect(markPrice({ high: 5, low: 4, bid: 2, ask: 3 })).toBe(2.5);
  });

  it("falls back to HL2 when bid/ask are missing", () => {
    expect(
      markPrice({
        high: 6,
        low: 4,
        bid: null as unknown as number,
        ask: null as unknown as number,
      }),
    ).toBe(5);
  });

  it("falls back to HL2 on crossed quotes (bid > ask)", () => {
    expect(markPrice({ high: 10, low: 8, bid: 5, ask: 3 })).toBe(9);
  });

  it("falls back to HL2 on blown spreads (ask > 10×bid with mid > $1)", () => {
    // Noise-day quote: bid=0.05, ask=10.00 ⇒ raw mid = 5.025 (phantom).
    // Guard triggers because ask > 10*bid AND mid > 1.
    expect(markPrice({ high: 0.2, low: 0.1, bid: 0.05, ask: 10.0 })).toBeCloseTo(0.15, 6);
  });

  it("does not apply blown-spread guard when mid is at/below $1", () => {
    // Penny-wide cheap option: ask/bid ratio >10 but mid is sub-dollar; keep mid.
    expect(markPrice({ high: 0.5, low: 0.3, bid: 0.05, ask: 0.6 })).toBeCloseTo(0.325, 6);
  });

  it("keeps midpoint for normal wide-but-not-blown spreads", () => {
    // ask/bid = 5x; guard does not fire (needs > 10x).
    expect(markPrice({ high: 3, low: 1, bid: 1, ask: 5 })).toBe(3);
  });
});

describe("isUsableQuote", () => {
  const q = (
    timestamp: string,
    bid: number | null | undefined,
    ask: number | null | undefined,
  ) => ({
    timestamp,
    bid,
    ask,
  });

  test("session-open cutoff is 09:32", () => {
    expect(SESSION_OPEN_CUTOFF).toBe("09:32");
  });

  test("drops quotes before 09:32 even when priced", () => {
    expect(isUsableQuote(q("2025-04-04 09:30", 1.0, 1.2))).toBe(false);
    expect(isUsableQuote(q("2025-04-04 09:31", 1.0, 1.2))).toBe(false);
  });

  test("keeps the first bar at 09:32 and everything after it", () => {
    expect(isUsableQuote(q("2025-04-04 09:32", 1.0, 1.2))).toBe(true);
    expect(isUsableQuote(q("2025-04-04 15:59", 1.0, 1.2))).toBe(true);
  });

  test("drops a zero quote (bid=ask=0) — an absence, not a price", () => {
    expect(isUsableQuote(q("2025-04-07 11:16", 0, 0))).toBe(false);
  });

  test("drops null / negative / non-finite two-sided quotes", () => {
    expect(isUsableQuote(q("2025-04-07 11:16", null, null))).toBe(false);
    expect(isUsableQuote(q("2025-04-07 11:16", -1, -1))).toBe(false);
    expect(isUsableQuote(q("2025-04-07 11:16", NaN, NaN))).toBe(false);
  });

  test("drops a one-sided zero quote — a zero side is a missing quote, not a price", () => {
    expect(isUsableQuote(q("2025-04-07 11:16", 0, 180.1))).toBe(false);
    expect(isUsableQuote(q("2025-04-07 11:16", 180.1, 0))).toBe(false);
    expect(isUsableQuote(q("2025-04-07 11:16", null, 1.5))).toBe(false);
    expect(isUsableQuote(q("2025-04-07 11:16", 1.5, undefined))).toBe(false);
  });

  test("keeps a no-bid quote on a near-worthless contract (bid 0, ask <= NO_BID_MAX_ASK)", () => {
    expect(NO_BID_MAX_ASK).toBe(0.1);
    expect(isUsableQuote(q("2025-11-24 14:31", 0, 0.05))).toBe(true);
    expect(isUsableQuote(q("2025-11-24 14:31", 0, 0.1))).toBe(true);
    expect(isUsableQuote(q("2025-11-24 14:31", 0, 0.15))).toBe(false);
    expect(isUsableQuote(q("2025-11-24 09:31", 0, 0.05))).toBe(false);
    expect(isUsableQuote(q("2025-11-24 14:31", 0.05, 0))).toBe(false);
    expect(isUsableQuote(q("2025-11-24 14:31", null, 0.05))).toBe(false);
  });

  test("keeps a quote when both bid and ask are positive", () => {
    expect(isUsableQuote(q("2025-04-07 11:16", 139.6, 146.75))).toBe(true);
    expect(isUsableQuote(q("2025-04-07 11:16", 0.05, 0.1))).toBe(true);
  });

  test("accepts bare HH:MM and HH:MM:SS timestamps", () => {
    expect(isUsableQuote(q("09:31", 1.0, 1.2))).toBe(false);
    expect(isUsableQuote(q("09:32:00", 1.0, 1.2))).toBe(true);
    expect(isUsableQuote(q("2025-04-04 09:31:59", 1.0, 1.2))).toBe(false);
  });

  test("filters an empty list to an empty list and a single record by the same rule", () => {
    expect([].filter(isUsableQuote)).toEqual([]);
    expect([q("2025-04-04 09:30", 0, 0)].filter(isUsableQuote)).toEqual([]);
    expect([q("2025-04-04 09:32", 0.9, 1.1)].filter(isUsableQuote)).toHaveLength(1);
  });
});

describe("parseLegsString", () => {
  it("parses single call leg", () => {
    const result = parseLegsString("SPY 470C");
    expect(result).toEqual([{ root: "SPY", strike: 470, type: "C", quantity: 1 }]);
  });

  it("parses two-leg call spread", () => {
    const result = parseLegsString("SPY 470C/465C");
    expect(result).toEqual([
      { root: "SPY", strike: 470, type: "C", quantity: 1 },
      { root: "SPY", strike: 465, type: "C", quantity: -1 },
    ]);
  });

  it("parses two-leg put spread", () => {
    const result = parseLegsString("SPX 4500P/4450P");
    expect(result).toEqual([
      { root: "SPX", strike: 4500, type: "P", quantity: 1 },
      { root: "SPX", strike: 4450, type: "P", quantity: -1 },
    ]);
  });

  it("parses three-leg butterfly", () => {
    const result = parseLegsString("SPY 490C/500C/510C");
    expect(result).toHaveLength(3);
    expect(result[0].quantity).toBe(1);
    expect(result[1].quantity).toBe(-1);
    expect(result[2].quantity).toBe(1);
  });

  it("throws for legs without strikes (hypothetical mode)", () => {
    expect(() => parseLegsString("SPX Put Spread")).toThrow("hypothetical mode");
  });

  it("throws for empty string", () => {
    expect(() => parseLegsString("")).toThrow();
  });

  it('parses verbose format "SPY Jan25 470 Call"', () => {
    const result = parseLegsString("SPY Jan25 470 Call");
    expect(result).toEqual([{ root: "SPY", strike: 470, type: "C", quantity: 1 }]);
  });

  it("parses verbose format with Put", () => {
    const result = parseLegsString("SPY Feb25 350 Put");
    expect(result).toEqual([{ root: "SPY", strike: 350, type: "P", quantity: 1 }]);
  });

  it("parses fractional strikes", () => {
    const result = parseLegsString("SPY 0.50C");
    expect(result).toEqual([{ root: "SPY", strike: 0.5, type: "C", quantity: 1 }]);
  });

  // Option Omega pipe-delimited format
  it("parses OO format ITM put spread (2 legs)", () => {
    const result = parseLegsString("27 Mar 17 6740 P BTO 14.00 | 27 Mar 17 6760 P STO 23.70");
    expect(result).toEqual([
      {
        root: "",
        strike: 6740,
        type: "P",
        quantity: 1,
        entryPrice: 14.0,
        contracts: 27,
        expiryHint: "Mar 17",
      },
      {
        root: "",
        strike: 6760,
        type: "P",
        quantity: -1,
        entryPrice: 23.7,
        contracts: 27,
        expiryHint: "Mar 17",
      },
    ]);
  });

  it("parses OO format double calendar (4 legs, same strikes different expiries)", () => {
    const result = parseLegsString(
      "397 Mar 12 6610 P STO 35.85 | 397 Mar 12 6925 C STO 10.90 | 397 Mar 13 6610 P BTO 42.80 | 397 Mar 13 6925 C BTO 15.15",
    );
    // All 4 legs kept — same strikes but different dates (calendar spread)
    expect(result).toEqual([
      {
        root: "",
        strike: 6610,
        type: "P",
        quantity: -1,
        entryPrice: 35.85,
        contracts: 397,
        expiryHint: "Mar 12",
      },
      {
        root: "",
        strike: 6925,
        type: "C",
        quantity: -1,
        entryPrice: 10.9,
        contracts: 397,
        expiryHint: "Mar 12",
      },
      {
        root: "",
        strike: 6610,
        type: "P",
        quantity: 1,
        entryPrice: 42.8,
        contracts: 397,
        expiryHint: "Mar 13",
      },
      {
        root: "",
        strike: 6925,
        type: "C",
        quantity: 1,
        entryPrice: 15.15,
        contracts: 397,
        expiryHint: "Mar 13",
      },
    ]);
  });

  it("OO format preserves BTO/STO direction correctly", () => {
    const result = parseLegsString("26 Feb 6 6870 P BTO 19.10 | 26 Feb 6 6890 P STO 27.90");
    expect(result[0].quantity).toBe(1); // BTO = long
    expect(result[1].quantity).toBe(-1); // STO = short
    expect(result[0].expiryHint).toBe("Feb 6");
  });

  it("OO format includes entry prices from fill data", () => {
    const result = parseLegsString("29 Mar 13 6725 P BTO 19.50 | 29 Mar 13 6745 P STO 29.35");
    expect(result[0].entryPrice).toBe(19.5);
    expect(result[1].entryPrice).toBe(29.35);
  });

  it("OO format deduplicates same-date same-strike fills (close fills)", () => {
    // Same date, same strike, opposite direction — second is a close fill
    const result = parseLegsString("10 Mar 12 6610 P STO 35.85 | 10 Mar 12 6610 P BTC 30.00");
    expect(result.length).toBe(1);
    expect(result[0].strike).toBe(6610);
    expect(result[0].quantity).toBe(-1); // keeps the opening STO
  });
});

describe("buildOccTicker", () => {
  it("builds standard call ticker", () => {
    expect(buildOccTicker("SPY", "2025-01-17", "C", 470)).toBe("SPY250117C00470000");
  });

  it("builds index put ticker", () => {
    expect(buildOccTicker("SPX", "2025-12-19", "P", 4500)).toBe("SPX251219P04500000");
  });

  it("handles penny strike", () => {
    expect(buildOccTicker("SPY", "2025-01-17", "C", 0.5)).toBe("SPY250117C00000500");
  });

  it("handles weekly root", () => {
    expect(buildOccTicker("SPXW", "2025-01-17", "C", 4500)).toBe("SPXW250117C04500000");
  });
});

describe("computeStrategyPnlPath", () => {
  it("produces exact order-invariant P&L across multiple legs", () => {
    const legValues = [
      { mark: 0.865, entry: 0.845, quantity: 1 },
      { mark: 1.59, entry: 0.255, quantity: -1 },
      { mark: 1.635, entry: 0.095, quantity: 1 },
      { mark: 1.54, entry: 1.505, quantity: -1 },
    ];

    const replay = (values: typeof legValues) => {
      const legs: ReplayLeg[] = values.map((leg, index) => ({
        occTicker: `LEG${index}`,
        quantity: leg.quantity,
        entryPrice: leg.entry,
        multiplier: 100,
      }));
      const bars: BarRow[][] = values.map((leg, index) => [
        {
          date: "2025-01-17",
          time: "09:31",
          open: leg.mark,
          high: leg.mark,
          low: leg.mark,
          close: leg.mark,
          volume: 10,
          ticker: `LEG${index}`,
        },
      ]);
      return computeStrategyPnlPath(legs, bars)[0].strategyPnl;
    };

    expect(replay(legValues)).toBe(19);
    expect(replay([...legValues].reverse())).toBe(19);
  });

  it("computes P&L for single leg with 3 bars", () => {
    const legs: ReplayLeg[] = [
      { occTicker: "SPY250117C00470000", quantity: 1, entryPrice: 5.0, multiplier: 100 },
    ];
    const bars: BarRow[][] = [
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 5.4,
          high: 5.6,
          low: 5.4,
          close: 5.55,
          volume: 100,
          ticker: "SPY250117C00470000",
        },
        {
          date: "2025-01-17",
          time: "09:32",
          open: 4.7,
          high: 4.9,
          low: 4.7,
          close: 4.85,
          volume: 100,
          ticker: "SPY250117C00470000",
        },
        {
          date: "2025-01-17",
          time: "09:33",
          open: 5.1,
          high: 5.3,
          low: 5.1,
          close: 5.25,
          volume: 100,
          ticker: "SPY250117C00470000",
        },
      ],
    ];

    const result = computeStrategyPnlPath(legs, bars);
    expect(result).toHaveLength(3);
    // HL2 = (5.60+5.40)/2=5.50, (4.90+4.70)/2=4.80, (5.30+5.10)/2=5.20
    // P&L = (HL2 - 5.00) * 1 * 100 = 50, -20, 20
    expect(result[0].strategyPnl).toBeCloseTo(50, 5);
    expect(result[1].strategyPnl).toBeCloseTo(-20, 5);
    expect(result[2].strategyPnl).toBeCloseTo(20, 5);
  });

  it("computes P&L for two-leg spread", () => {
    const legs: ReplayLeg[] = [
      { occTicker: "LEG1", quantity: 1, entryPrice: 5.0, multiplier: 100 },
      { occTicker: "LEG2", quantity: -1, entryPrice: 3.0, multiplier: 100 },
    ];
    const bars: BarRow[][] = [
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 5.4,
          high: 6.0,
          low: 5.4,
          close: 5.8,
          volume: 10,
          ticker: "LEG1",
        },
      ],
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 3.4,
          high: 4.0,
          low: 3.4,
          close: 3.8,
          volume: 10,
          ticker: "LEG2",
        },
      ],
    ];

    const result = computeStrategyPnlPath(legs, bars);
    expect(result).toHaveLength(1);
    // Leg1: (5.70 - 5.00) * 1 * 100 = 70
    // Leg2: (3.70 - 3.00) * -1 * 100 = -70
    // Combined = 0
    expect(result[0].strategyPnl).toBeCloseTo(0, 5);
  });

  it("returns empty array for empty bars", () => {
    const legs: ReplayLeg[] = [{ occTicker: "X", quantity: 1, entryPrice: 1.0, multiplier: 100 }];
    const result = computeStrategyPnlPath(legs, [[]]);
    expect(result).toEqual([]);
  });

  it("includes legPrices in each point", () => {
    const legs: ReplayLeg[] = [
      { occTicker: "LEG1", quantity: 1, entryPrice: 5.0, multiplier: 100 },
    ];
    const bars: BarRow[][] = [
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 5.4,
          high: 5.6,
          low: 5.4,
          close: 5.55,
          volume: 100,
          ticker: "LEG1",
        },
      ],
    ];

    const result = computeStrategyPnlPath(legs, bars);
    expect(result[0].legPrices).toEqual([5.5]);
  });

  // Forward-fill tests
  it("forward-fills leg 2 missing bar at 09:32 using 09:31 price", () => {
    const legs: ReplayLeg[] = [
      { occTicker: "LEG1", quantity: 1, entryPrice: 5.0, multiplier: 100 },
      { occTicker: "LEG2", quantity: -1, entryPrice: 3.0, multiplier: 100 },
    ];
    const bars: BarRow[][] = [
      // Leg 1 has bars at 09:31, 09:32, 09:33
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 5.4,
          high: 5.6,
          low: 5.4,
          close: 5.55,
          volume: 10,
          ticker: "LEG1",
        },
        {
          date: "2025-01-17",
          time: "09:32",
          open: 5.5,
          high: 5.7,
          low: 5.5,
          close: 5.65,
          volume: 10,
          ticker: "LEG1",
        },
        {
          date: "2025-01-17",
          time: "09:33",
          open: 5.3,
          high: 5.5,
          low: 5.3,
          close: 5.45,
          volume: 10,
          ticker: "LEG1",
        },
      ],
      // Leg 2 has bars at 09:31 and 09:33 only (missing 09:32)
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 3.2,
          high: 3.4,
          low: 3.2,
          close: 3.35,
          volume: 10,
          ticker: "LEG2",
        },
        {
          date: "2025-01-17",
          time: "09:33",
          open: 3.1,
          high: 3.3,
          low: 3.1,
          close: 3.25,
          volume: 10,
          ticker: "LEG2",
        },
      ],
    ];

    const result = computeStrategyPnlPath(legs, bars);
    // Should have 3 data points (union with forward-fill), not 2 (intersection)
    expect(result).toHaveLength(3);
    // At 09:32: leg 2 forward-fills from 09:31 bar → HL2 = (3.40+3.20)/2 = 3.30
    expect(result[1].timestamp).toBe("2025-01-17 09:32");
    expect(result[1].legPrices[1]).toBeCloseTo(3.3, 5); // forward-filled from 09:31
    // Leg 1 at 09:32: HL2 = (5.70+5.50)/2 = 5.60
    // P&L = (5.60 - 5.00) * 1 * 100 + (3.30 - 3.00) * -1 * 100 = 60 + (-30) = 30
    expect(result[1].strategyPnl).toBeCloseTo(30, 5);
  });

  it("forward-fills across multiple missing bars", () => {
    const legs: ReplayLeg[] = [
      { occTicker: "LEG1", quantity: 1, entryPrice: 5.0, multiplier: 100 },
      { occTicker: "LEG2", quantity: -1, entryPrice: 3.0, multiplier: 100 },
    ];
    const bars: BarRow[][] = [
      // Leg 1 has bars at 09:31, 09:32, 09:33
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 5.4,
          high: 5.6,
          low: 5.4,
          close: 5.55,
          volume: 10,
          ticker: "LEG1",
        },
        {
          date: "2025-01-17",
          time: "09:32",
          open: 5.5,
          high: 5.7,
          low: 5.5,
          close: 5.65,
          volume: 10,
          ticker: "LEG1",
        },
        {
          date: "2025-01-17",
          time: "09:33",
          open: 5.3,
          high: 5.5,
          low: 5.3,
          close: 5.45,
          volume: 10,
          ticker: "LEG1",
        },
      ],
      // Leg 2 only has bar at 09:31 and 09:33 (09:32 forward-filled)
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 3.2,
          high: 3.4,
          low: 3.2,
          close: 3.35,
          volume: 10,
          ticker: "LEG2",
        },
        {
          date: "2025-01-17",
          time: "09:33",
          open: 3.1,
          high: 3.3,
          low: 3.1,
          close: 3.25,
          volume: 10,
          ticker: "LEG2",
        },
      ],
    ];

    const result = computeStrategyPnlPath(legs, bars);
    expect(result).toHaveLength(3);
    // 09:32 uses leg 2's 09:31 price (forward-fill)
    expect(result[1].legPrices[1]).toBeCloseTo(3.3, 5);
  });

  it("returns empty when a leg has NO bars at all (nothing to forward-fill from)", () => {
    const legs: ReplayLeg[] = [
      { occTicker: "LEG1", quantity: 1, entryPrice: 5.0, multiplier: 100 },
      { occTicker: "LEG2", quantity: -1, entryPrice: 3.0, multiplier: 100 },
    ];
    const bars: BarRow[][] = [
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 5.4,
          high: 5.6,
          low: 5.4,
          close: 5.55,
          volume: 10,
          ticker: "LEG1",
        },
      ],
      [], // Leg 2 has no bars at all
    ];

    const result = computeStrategyPnlPath(legs, bars);
    expect(result).toEqual([]);
  });

  it("single leg needs no forward-fill (same behavior as before)", () => {
    const legs: ReplayLeg[] = [
      { occTicker: "LEG1", quantity: 1, entryPrice: 5.0, multiplier: 100 },
    ];
    const bars: BarRow[][] = [
      [
        {
          date: "2025-01-17",
          time: "09:31",
          open: 5.4,
          high: 5.6,
          low: 5.4,
          close: 5.55,
          volume: 100,
          ticker: "LEG1",
        },
        {
          date: "2025-01-17",
          time: "09:32",
          open: 4.7,
          high: 4.9,
          low: 4.7,
          close: 4.85,
          volume: 100,
          ticker: "LEG1",
        },
      ],
    ];

    const result = computeStrategyPnlPath(legs, bars);
    expect(result).toHaveLength(2);
    expect(result[0].strategyPnl).toBeCloseTo(50, 5);
    expect(result[1].strategyPnl).toBeCloseTo(-20, 5);
  });
});

describe("computeReplayMfeMae", () => {
  it("finds MFE and MAE in mixed path", () => {
    const path: PnlPoint[] = [
      { timestamp: "2025-01-17 09:31", strategyPnl: 50, legPrices: [] },
      { timestamp: "2025-01-17 09:32", strategyPnl: -20, legPrices: [] },
      { timestamp: "2025-01-17 09:33", strategyPnl: 100, legPrices: [] },
      { timestamp: "2025-01-17 09:34", strategyPnl: -10, legPrices: [] },
      { timestamp: "2025-01-17 09:35", strategyPnl: 30, legPrices: [] },
    ];

    const result = computeReplayMfeMae(path);
    expect(result.mfe).toBe(100);
    expect(result.mae).toBe(-20);
    expect(result.mfeTimestamp).toBe("2025-01-17 09:33");
    expect(result.maeTimestamp).toBe("2025-01-17 09:32");
  });

  it("handles all positive path", () => {
    const path: PnlPoint[] = [
      { timestamp: "2025-01-17 09:31", strategyPnl: 10, legPrices: [] },
      { timestamp: "2025-01-17 09:32", strategyPnl: 50, legPrices: [] },
      { timestamp: "2025-01-17 09:33", strategyPnl: 30, legPrices: [] },
    ];

    const result = computeReplayMfeMae(path);
    expect(result.mfe).toBe(50);
    expect(result.mae).toBe(10);
  });

  it("returns zeros for empty path", () => {
    const result = computeReplayMfeMae([]);
    expect(result.mfe).toBe(0);
    expect(result.mae).toBe(0);
    expect(result.mfeTimestamp).toBe("");
    expect(result.maeTimestamp).toBe("");
  });

  it("handles single point", () => {
    const path: PnlPoint[] = [{ timestamp: "2025-01-17 09:31", strategyPnl: 42, legPrices: [] }];

    const result = computeReplayMfeMae(path);
    expect(result.mfe).toBe(42);
    expect(result.mae).toBe(42);
    expect(result.mfeTimestamp).toBe("2025-01-17 09:31");
    expect(result.maeTimestamp).toBe("2025-01-17 09:31");
  });
});

describe("resolveOODateRange", () => {
  it("returns tradeOpenDate→maxExpiry range for calendar spread legs", () => {
    const legs = [
      { root: "", strike: 6610, type: "P" as const, quantity: -1, expiryHint: "Mar 12" },
      { root: "", strike: 6925, type: "C" as const, quantity: -1, expiryHint: "Mar 12" },
      { root: "", strike: 6610, type: "P" as const, quantity: 1, expiryHint: "Mar 13" },
      { root: "", strike: 6925, type: "C" as const, quantity: 1, expiryHint: "Mar 13" },
    ];

    const result = resolveOODateRange(legs, "2026", "2026-03-10");
    expect(result).toEqual({ from: "2026-03-10", to: "2026-03-13" });
  });

  it("returns tradeOpenDate→expiry for single-expiry legs", () => {
    const legs = [
      { root: "", strike: 6740, type: "P" as const, quantity: 1, expiryHint: "Mar 17" },
      { root: "", strike: 6760, type: "P" as const, quantity: -1, expiryHint: "Mar 17" },
    ];

    const result = resolveOODateRange(legs, "2026", "2026-03-14");
    expect(result).toEqual({ from: "2026-03-14", to: "2026-03-17" });
  });

  it("rolls a hint before the open date into the next year; a same-day expiry stays", () => {
    const calendar = [
      { root: "", strike: 5900, type: "P" as const, quantity: -1, expiryHint: "Dec 29" },
      { root: "", strike: 5900, type: "P" as const, quantity: 1, expiryHint: "Jan 16" },
    ];

    const result = resolveOODateRange(calendar, "2025", "2025-12-29");
    expect(result).toEqual({ from: "2025-12-29", to: "2026-01-16" });
  });

  it("maps an upper-case month to the same month", () => {
    const legs = [
      { root: "", strike: 5900, type: "P" as const, quantity: 1, expiryHint: "MAR 17" },
    ];

    const result = resolveOODateRange(legs, "2026", "2026-03-14");
    expect(result).toEqual({ from: "2026-03-14", to: "2026-03-17" });
  });

  it("refuses an unrecognized month instead of defaulting to January", () => {
    const legs = [
      { root: "", strike: 5900, type: "P" as const, quantity: 1, expiryHint: "Foo 17" },
    ];

    expect(() => resolveOODateRange(legs, "2026", "2026-03-14")).toThrow(/Unknown month "Foo"/);
    for (const word of ["constructor", "__proto__"]) {
      const proto = [{ ...legs[0], expiryHint: `${word} 17` }];
      expect(() => resolveOODateRange(proto, "2026", "2026-03-14")).toThrow(/Unknown month/);
    }
  });

  it("returns null when no legs have expiryHint", () => {
    const legs = [
      { root: "SPY", strike: 470, type: "C" as const, quantity: 1 },
      { root: "SPY", strike: 465, type: "C" as const, quantity: -1 },
    ];

    const result = resolveOODateRange(legs, "2025", "2025-01-14");
    expect(result).toBeNull();
  });
});

describe("expiration minute", () => {
  test("a leg at 16:00 on its expiry day gets the intrinsic delta, not null", () => {
    const legs = [
      { occTicker: "SPXW250115P06000000", quantity: -1, entryPrice: 2, multiplier: 100 },
    ];
    const bar = (time: string, mid: number) => ({
      ticker: "SPXW250115P06000000",
      date: "2025-01-15",
      time,
      open: mid,
      high: mid,
      low: mid,
      close: mid,
      bid: mid - 0.1,
      ask: mid + 0.1,
      volume: 0,
    });
    const path = computeStrategyPnlPath(legs, [[bar("15:59", 10.5), bar("16:00", 12)]], {
      underlyingPrices: new Map([
        ["2025-01-15 15:59", 5990],
        ["2025-01-15 16:00", 5988],
      ]),
      sortedTimestamps: ["2025-01-15 15:59", "2025-01-15 16:00"],
      legs: [{ strike: 6000, type: "P", expiryDate: "2025-01-15" }],
      riskFreeRate: 0.045,
      dividendYield: 0.015,
    });
    const atExpiry = path[1].legGreeks?.[0];
    expect(atExpiry?.delta).toBe(-1); // put in the money
    expect(atExpiry?.iv).toBeNull(); // decomposition keeps its intrinsic step
    expect(path[1].netDelta).toBe(1); // short put: -1 contract x -1 delta
  });
});

describe("below-bound mid", () => {
  test("an in-the-money leg whose mid is below its lower bound still gets an IV", () => {
    const legs = [
      { occTicker: "SPXW250115P06000000", quantity: -1, entryPrice: 2, multiplier: 100 },
    ];
    const bar = (time: string, mid: number) => ({
      ticker: "SPXW250115P06000000",
      date: "2025-01-15",
      time,
      open: mid,
      high: mid,
      low: mid,
      close: mid,
      bid: mid - 0.1,
      ask: mid + 0.1,
      volume: 0,
    });
    // Spot 5990 gives intrinsic 10; the quote (taken seconds earlier) says 8.
    const path = computeStrategyPnlPath(legs, [[bar("15:00", 8), bar("15:01", 12)]], {
      underlyingPrices: new Map([
        ["2025-01-15 15:00", 5990],
        ["2025-01-15 15:01", 5988],
      ]),
      sortedTimestamps: ["2025-01-15 15:00", "2025-01-15 15:01"],
      legs: [{ strike: 6000, type: "P", expiryDate: "2025-01-15" }],
      riskFreeRate: 0.045,
      dividendYield: 0.015,
    });
    expect(path[0].legPrices[0]).toBe(8);
    expect(path[0].legGreeks?.[0]?.iv).toEqual(expect.any(Number));
    expect(path[0].legGreeks?.[0]?.iv).toBeGreaterThan(0);
  });
});

describe("lower-bound adjustment limits", () => {
  const RATE = 0.045;
  const YIELD = 0.015;
  const greeksFor = (o: {
    type: "C" | "P";
    strike: number;
    spot: number;
    mid: number;
    expiry: string;
  }) => {
    const occTicker = `SPXW${o.expiry.slice(2).replaceAll("-", "")}${o.type}${String(o.strike * 1000).padStart(8, "0")}`;
    const ts = "2025-01-15 15:00";
    const [point] = computeStrategyPnlPath(
      [{ occTicker, quantity: 1, entryPrice: 1, multiplier: 100 }],
      [
        [
          {
            ticker: occTicker,
            date: "2025-01-15",
            time: "15:00",
            open: o.mid,
            high: o.mid,
            low: o.mid,
            close: o.mid,
            volume: 0,
          },
        ],
      ],
      {
        underlyingPrices: new Map([[ts, o.spot]]),
        sortedTimestamps: [ts],
        legs: [{ strike: o.strike, type: o.type, expiryDate: o.expiry }],
        riskFreeRate: RATE,
        dividendYield: YIELD,
      },
    );
    return point;
  };

  test("a mid far below the bound gets no greeks instead of a confident delta", () => {
    const point = greeksFor({
      type: "P",
      strike: 6000,
      spot: 5900,
      mid: 0.025,
      expiry: "2025-01-15",
    });
    expect(point.legGreeks?.[0]).toEqual({
      delta: null,
      gamma: null,
      theta: null,
      vega: null,
      iv: null,
    });
    expect(point.netDelta).toBeNull();
  });

  test("the gap limit is 0.05% of the spot", () => {
    const at = (mid: number) =>
      greeksFor({ type: "P", strike: 6000, spot: 5990, mid, expiry: "2025-01-15" }).legGreeks![0];
    expect(at(7.1).delta).toEqual(expect.any(Number)); // 2.9 below, limit 2.995
    expect(at(6.9).delta).toBeNull();
  });

  test("an adjusted leg is flagged, a normally priced one is not", () => {
    const at = (mid: number) =>
      greeksFor({ type: "P", strike: 6000, spot: 5990, mid, expiry: "2025-01-15" }).legGreeks![0];
    expect(at(8).adjusted).toBe("lower_bound");
    expect(at(12)).not.toHaveProperty("adjusted");
  });

  test.each([
    [7, "2025-01-22"],
    [30, "2025-02-14"],
    [90, "2025-04-15"],
    [180, "2025-07-14"],
    [365, "2026-01-15"],
  ])("the bound matches the solver's own at %i days", (days, expiry) => {
    const t = (days + 1 / 24) / 365;
    const bound = 6000 * Math.exp(-YIELD * t) - 5000 * Math.exp(-RATE * t);
    const g = greeksFor({ type: "C", strike: 5000, spot: 6000, mid: bound - 0.5, expiry })
      .legGreeks![0];
    expect(g.iv).toEqual(expect.any(Number));
    expect(g.delta).toBeGreaterThan(0.95);
    expect(g.adjusted).toBe("lower_bound");
  });
});

describe("usableLegQuotes", () => {
  const row = (time: string, bid: number, ask: number): QuoteRow => ({
    occ_ticker: "SPXW251124P06800000",
    timestamp: `2025-11-24 ${time}`,
    bid,
    ask,
  });

  test("a no-bid row right after a real price is a broken row, not a price", () => {
    const rows = [row("10:00", 29, 31), row("10:01", 0, 0.05), row("10:02", 30, 32)];
    expect(usableLegQuotes(rows)).toEqual({ quotes: [rows[0], rows[2]], rejectedNoBidRows: 1 });
  });

  test("a no-bid row is a price after a small two-sided price or without any", () => {
    const decaying = [row("10:00", 0.05, 0.1), row("10:01", 0, 0.05), row("10:02", 0, 0.05)];
    expect(usableLegQuotes(decaying)).toEqual({ quotes: decaying, rejectedNoBidRows: 0 });
    const neverBid = [row("10:00", 0, 0.05), row("10:01", 0, 0.1)];
    expect(usableLegQuotes(neverBid)).toEqual({ quotes: neverBid, rejectedNoBidRows: 0 });
  });

  test("an opening-rotation quote is not the last two-sided price", () => {
    const rows = [row("09:31", 4, 6), row("09:32", 0, 0.05)];
    expect(usableLegQuotes(rows)).toEqual({ quotes: [rows[1]], rejectedNoBidRows: 0 });
  });
});

describe("unknownQuotesAreMinuteStart", () => {
  const KEY = "TRADEBLOCKS_UNKNOWN_QUOTE_TIMING";
  test("off by default, on for start, any other value is refused", () => {
    expect(unknownQuotesAreMinuteStart({})).toBe(false);
    expect(unknownQuotesAreMinuteStart({ [KEY]: "" })).toBe(false);
    expect(unknownQuotesAreMinuteStart({ [KEY]: "start" })).toBe(true);
    expect(() => unknownQuotesAreMinuteStart({ [KEY]: "end" })).toThrow(
      /TRADEBLOCKS_UNKNOWN_QUOTE_TIMING must be "start", got "end"/,
    );
  });
});

describe("quoteMinuteTiming", () => {
  const row = (extra: Partial<QuoteRow>): QuoteRow => ({
    occ_ticker: "SPXW251124P06800000",
    timestamp: "2025-11-24 10:00",
    bid: 1,
    ask: 1.2,
    ...extra,
  });

  test("only provenance that names ThetaData counts as start of the minute", () => {
    expect(quoteMinuteTiming([row({ source: "nbbo", greeks_source: "thetadata" })])).toBe("start");
    expect(
      quoteMinuteTiming([
        row({ greeks_source: "computed", gamma_source: "computed_thetadata_quote_mid_sofr_q0" }),
      ]),
    ).toBe("start");
    // One row names the provider for the contract's whole date.
    expect(
      quoteMinuteTiming([
        row({ source: "nbbo", greeks_source: "computed" }),
        row({ source: "nbbo", greeks_source: "thetadata" }),
      ]),
    ).toBe("start");
  });

  test("Massive minute closes are end of the minute; an nbbo label alone is unknown", () => {
    expect(quoteMinuteTiming([row({ source: "synth_close", greeks_source: "computed" })])).toBe(
      "end",
    );
    expect(quoteMinuteTiming([row({ greeks_source: "massive" })])).toBe("end");
    expect(quoteMinuteTiming([row({ source: "nbbo", greeks_source: "computed" })])).toBe("unknown");
    expect(quoteMinuteTiming([row({})])).toBe("unknown");
    expect(quoteMinuteTiming([])).toBe("unknown");
  });
});
