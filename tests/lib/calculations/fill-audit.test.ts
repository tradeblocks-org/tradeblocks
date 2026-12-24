import {
  auditFillTrade,
  drawFillAuditSample,
  fillAuditQuoteAt,
  fillAuditTicker,
  parseFillAuditLegs,
  type FillAuditMinute,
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
