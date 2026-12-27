import {
  auditFillTrade,
  drawFillAuditSample,
  findTargetOvershoots,
  fillAuditQuoteAt,
  fillAuditTicker,
  parseFillAuditLegs,
  type FillAuditMinute,
  type FillAuditTrade,
} from "@tradeblocks/lib";
import { describe, expect, it } from "@jest/globals";
import {
  FILL_AUDIT_CASES,
  type FillAuditCase,
} from "../../../packages/mcp-server/tests/fixtures/fill-audit-cases";

const ARTIFACT = { widthOverMid: 0.5, midJump: 0.2 };

const prevMinute = (t: string) => {
  const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) - 1;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

/** The case's quotes as minutes per ticker: the fill minute and the minute before (mid only). */
function minutes(c: FillAuditCase, ev: "entry" | "exit"): Map<string, FillAuditMinute[]> {
  const out = new Map<string, FillAuditMinute[]>();
  for (const q of c.quotes.filter((x) => x.ev === ev)) {
    const list: FillAuditMinute[] = [];
    if (q.prevMid !== null)
      list.push({ time: prevMinute(q.time), bid: null, ask: null, mid: q.prevMid });
    if (q.bid !== null) list.push({ time: q.time, bid: q.bid, ask: q.ask, mid: q.mid });
    out.set(q.ticker, list);
  }
  return out;
}

function audit(c: FillAuditCase) {
  const t = c.trade;
  const legs = parseFillAuditLegs(t.legs, t.dateOpened)!;
  return auditFillTrade(
    {
      ...t,
      commissions: t.comm,
      contracts: t.n,
      plNetOfFees: true,
    },
    ["random"],
    legs,
    {
      tickers: legs.map((l) => fillAuditTicker("SPXW", l)),
      entryMinutes: minutes(c, "entry"),
      exitMinutes: minutes(c, "exit"),
      exitBar: c.spot,
      underlying: "SPX",
      quotePartitions: ["SPX", "SPX_TERM"],
      tolerancePerShare: 0.05,
      artifact: ARTIFACT,
    },
  );
}

describe("fill audit: legs and tickers", () => {
  it("parses Option Omega legs and rolls an expiry before the open date into the next year", () => {
    const legs = parseFillAuditLegs(
      "1 Jan 5 4825.5 P STO 1.20 | 2 Dec 31 4800 C BTO 3",
      "2024-12-20",
    )!;
    expect(legs).toEqual([
      { contracts: 1, expiry: "2025-01-05", strike: 4825.5, right: "P", side: "STO", fill: 1.2 },
      { contracts: 2, expiry: "2024-12-31", strike: 4800, right: "C", side: "BTO", fill: 3 },
    ]);
    expect(fillAuditTicker("SPXW", legs[0])).toBe("SPXW250105P04825500");
    expect(parseFillAuditLegs("SPX 4500P", "2024-01-02")).toBeNull();
  });
});

describe("fill audit: sample", () => {
  const trades = Array.from({ length: 40 }, (_, i) => ({
    key: `2024-01-${String(1 + (i % 28)).padStart(2, "0")} 10:${String(i).padStart(2, "0")}:00`,
    dateClosed: `2024-02-${String(1 + (i % 9)).padStart(2, "0")}`,
    pl: ((i * 37) % 23) - 11,
  }));
  const rule = { seed: 42, random: 5, worstDays: 2, bestDays: 1 };

  it("is deterministic and draws every trade of the worst and best closing days", () => {
    const a = drawFillAuditSample(trades, rule);
    expect([...drawFillAuditSample([...trades].reverse(), rule).entries()].sort()).toEqual(
      [...a.entries()].sort(),
    );
    expect([...a.values()].filter((d) => d.includes("random"))).toHaveLength(5);
    const byDay = new Map<string, number>();
    for (const t of trades) byDay.set(t.dateClosed, (byDay.get(t.dateClosed) ?? 0) + t.pl);
    const days = [...byDay.entries()].sort((x, y) => x[1] - y[1]);
    for (const t of trades) {
      const drawn = a.get(t.key) ?? [];
      expect(drawn.includes("worstDay")).toBe([days[0][0], days[1][0]].includes(t.dateClosed));
      expect(drawn.includes("bestDay")).toBe(days[days.length - 1][0] === t.dateClosed);
    }
    expect(drawFillAuditSample(trades, { ...rule, seed: 7 })).not.toEqual(a);
  });
});

describe("fill audit: findings per case", () => {
  for (const c of FILL_AUDIT_CASES) {
    it(`${c.name}: matches the reference audit`, () => {
      expect(audit(c)).toMatchObject(c.expected);
    });
  }

  it("flags both legs of a broken exit quote, and only the jumping leg when one leg is broken", () => {
    const why = (name: string) => audit(FILL_AUDIT_CASES.find((c) => c.name === name)!).artifacts;
    expect(why("brokenBothLegs")).toEqual([
      {
        at: "exit",
        leg: "SPXW240315C05000000",
        why: [
          "width 160.00 is 160.0% of the mid 100.00",
          "mid moved 300.0% against the minute before",
        ],
      },
      {
        at: "exit",
        leg: "SPXW240419C05000000",
        why: [
          "width 520.00 is 173.3% of the mid 300.00",
          "mid moved 500.0% against the minute before",
        ],
      },
    ]);
    expect(why("brokenOneLeg")).toEqual([
      {
        at: "exit",
        leg: "SPXW240503C05110000",
        why: ["mid moved 25.0% against the minute before"],
      },
    ]);
    for (const name of ["clean", "cleanLater", "expiryExit1559", "expiryExit1600"])
      expect(why(name)).toEqual([]);
  });
});

describe("fill audit: exit at the close", () => {
  const m = (time: string, bid: number, ask: number): FillAuditMinute => ({
    time,
    bid,
    ask,
    mid: (bid + ask) / 2,
  });

  it("an exit at 16:00 without a 16:00 quote uses the last quoted minute before it and names it", () => {
    const q = fillAuditQuoteAt([m("15:58", 4, 4.4), m("15:59", 4.1, 4.5)], "16:00", true)!;
    expect(q).toEqual({
      minute: "15:59",
      bid: 4.1,
      ask: 4.5,
      mid: 4.3,
      midJumpVsPrevMinute: 0.0238,
    });
    expect(fillAuditQuoteAt([m("15:59", 4.1, 4.5)], "16:00", false)).toBeNull();
  });

  it("does not audit a trade whose legs all settle at expiry", () => {
    const c = FILL_AUDIT_CASES.find((x) => x.name === "expiryExit1600")!;
    const r = audit({
      ...c,
      trade: { ...c.trade, legs: "1 Aug 30 5600 C STO 101.00 | 1 Aug 30 5700 C BTO 80.00" },
    });
    expect(r).toMatchObject({
      legsQuoted: false,
      notQuoted: expect.stringMatching(/SPXW240830C05700000 entry/),
    });
  });
});

describe("fill audit: leg ratios and mid-day missing quotes", () => {
  const m = (time: string, bid: number, ask: number): FillAuditMinute => ({
    time,
    bid,
    ask,
    mid: (bid + ask) / 2,
  });

  it("weights leg quotes by legs[i].contracts / t.contracts for a 10/20/10 butterfly", () => {
    const legsStr =
      "10 Mar 15 5000 C BTO 50.00 | 20 Mar 15 5050 C STO 30.00 | 10 Mar 15 5100 C BTO 15.00";
    const legs = parseFillAuditLegs(legsStr, "2024-03-14")!;
    const tickers = legs.map((l) => fillAuditTicker("SPXW", l));
    const entryMinutes = new Map<string, FillAuditMinute[]>([
      [tickers[0], [m("10:00", 49.8, 50.2)]],
      [tickers[1], [m("10:00", 29.8, 30.2)]],
      [tickers[2], [m("10:00", 14.8, 15.2)]],
    ]);
    const exitMinutes = new Map<string, FillAuditMinute[]>([
      [tickers[0], [m("14:00", 54.8, 55.2)]],
      [tickers[1], [m("14:00", 34.8, 35.2)]],
      [tickers[2], [m("14:00", 19.8, 20.2)]],
    ]);
    // Opening debit per lot = -50 + 2*30 - 15 = -5 ($-500/lot); exit at mid = +55 - 2*35 + 20 = +5 ($+500/lot); total P/L = 0
    const r = auditFillTrade(
      {
        dateOpened: "2024-03-14",
        timeOpened: "10:00:00",
        dateClosed: "2024-03-15",
        timeClosed: "14:00:00",
        legs: legsStr,
        pl: 0,
        premium: -500,
        commissions: 0,
        plNetOfFees: true,
        contracts: 10,
        reasonForClose: "Profit Target",
      },
      ["random"],
      legs,
      {
        tickers,
        entryMinutes,
        exitMinutes,
        exitBar: null,
        underlying: "SPX",
        quotePartitions: ["SPX"],
        tolerancePerShare: 0.05,
        artifact: ARTIFACT,
      },
    );
    expect(r.legsQuoted).toBe(true);
    const findings = r.findings as Record<string, unknown>[];
    const exitFinding = findings.find((f) => f.at === "exit")!;
    expect(exitFinding).toMatchObject({
      netCredit: 5,
      naturalCredit: 4.2,
      midCredit: 5,
      bestCredit: 5.8,
      creditMinusMid: 0,
      outsideQuotes: false,
    });
  });

  it("does not settle a same-day leg closed mid-day with no exit quote", () => {
    const legsStr = "1 Mar 15 5050 C STO 30.00 | 1 Apr 19 5050 C BTO 50.00";
    const legs = parseFillAuditLegs(legsStr, "2024-03-14")!;
    const tickers = legs.map((l) => fillAuditTicker("SPXW", l));
    const entryMinutes = new Map<string, FillAuditMinute[]>([
      [tickers[0], [m("10:00", 29.8, 30.2)]],
      [tickers[1], [m("10:00", 49.8, 50.2)]],
    ]);
    // Same-day short leg has NO quote at 13:00; only the longer-dated leg is quoted.
    const exitMinutes = new Map<string, FillAuditMinute[]>([
      [tickers[0], []],
      [tickers[1], [m("13:00", 54.8, 55.2)]],
    ]);
    const r = auditFillTrade(
      {
        dateOpened: "2024-03-14",
        timeOpened: "10:00:00",
        dateClosed: "2024-03-15",
        timeClosed: "13:00:00",
        legs: legsStr,
        pl: 500,
        premium: -2000,
        commissions: 0,
        plNetOfFees: true,
        contracts: 1,
        reasonForClose: "Profit Target",
      },
      ["random"],
      legs,
      {
        tickers,
        entryMinutes,
        exitMinutes,
        exitBar: { open: 5060, high: 5062, low: 5058, close: 5060 },
        underlying: "SPX",
        quotePartitions: ["SPX", "SPX_TERM"],
        tolerancePerShare: 0.05,
        artifact: ARTIFACT,
      },
    );
    expect(r).toMatchObject({
      legsQuoted: false,
      notQuoted: expect.stringMatching(/SPXW240315C05050000 exit/),
    });
    expect(r.settledAtExit).toBeUndefined();
  });
});

describe("findTargetOvershoots", () => {
  const trade = (over: Partial<FillAuditTrade>): FillAuditTrade => ({
    dateOpened: "2024-01-08",
    timeOpened: "10:00:00",
    dateClosed: "2024-01-12",
    timeClosed: "10:12:00",
    legs: "1 Mar 8 4700 C STO 100.00 | 1 Apr 5 4700 C BTO 140.00",
    pl: 1200,
    premium: -4000,
    commissions: 6.4,
    plNetOfFees: true,
    contracts: 1,
    reasonForClose: "Profit Target",
    ...over,
  });
  const target = { type: "percentage" as const, value: 30, maxMultiple: 3 };

  it("lists only target closes above the multiple, largest first, per contract and before fees", () => {
    const r = findTargetOvershoots(
      [
        trade({}), // at the target
        trade({ pl: 3593.6 }), // 3600 before fees = exactly 3 x 1200: not above
        trade({ pl: 3594.6, dateOpened: "2024-01-09" }),
        trade({ pl: 500000, contracts: 2, commissions: 12.8, dateOpened: "2024-01-10" }),
        trade({ pl: 500000, reasonForClose: "Stop Loss" }),
        trade({ pl: 500000, reasonForClose: undefined }),
      ],
      target,
    );
    expect(r.targetCloses).toBe(4);
    expect(r.overshoots.map((o) => [o.dateOpened, o.targetAmount, o.multiple])).toEqual([
      ["2024-01-10", 1200, 208.34],
      ["2024-01-09", 1200, 3],
    ]);
  });

  it("takes a fixed target in dollars per share and a gross P/L as it is", () => {
    const r = findTargetOvershoots([trade({ pl: 2000, plNetOfFees: false })], {
      type: "fixedAmount",
      value: 5,
      maxMultiple: 3,
    });
    expect(r.overshoots).toMatchObject([{ targetAmount: 500, multiple: 4 }]);
  });

  it("counts target closes without a premium instead of passing them", () => {
    expect(findTargetOvershoots([trade({ premium: 0 })], target)).toEqual({
      targetCloses: 1,
      unusable: 1,
      overshoots: [],
    });
  });
});
