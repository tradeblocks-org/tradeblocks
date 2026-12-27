/**
 * Fill audit: Option Omega fills against the stored minute quotes.
 *
 * Pure logic for the audit_fills tool: parse the Option Omega legs string,
 * draw a deterministic sample (random trades plus every trade of the worst and
 * best closing days), and compare each sampled trade's fills with the leg
 * quotes at the entry and exit minute. The trade log has a fill price per leg
 * at entry only; the exit is the net credit rebuilt from P/L, opening premium,
 * commissions and contracts (exitPriceSource "net").
 *
 * A fill is flagged as a quote artifact when, at its fill minute, any leg's
 * width (ask - bid) exceeds `widthOverMid` of that leg's own mid, a leg's mid
 * moved more than `midJump` (relative) against the previous quoted minute, or a
 * leg's bid/ask is zero or crossed.
 *
 * At an exit at expiry the expiring leg settles and is not sold: only a leg
 * expiring on the exit day can settle; its value is the intrinsic value from
 * the underlying's minute bar at the exit minute (null without a bar) and only
 * the other legs' sale is compared with their quotes.
 */

export type FillAuditDrawn = "random" | "worstDay" | "bestDay";

export interface FillAuditLeg {
  contracts: number;
  expiry: string; // YYYY-MM-DD
  strike: number;
  right: "C" | "P";
  side: "BTO" | "STO";
  fill: number;
}

export interface FillAuditMinute {
  time: string; // HH:MM
  bid: number | null;
  ask: number | null;
  mid: number | null;
}

export interface FillAuditBar {
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface FillAuditTrade {
  dateOpened: string;
  timeOpened: string;
  dateClosed: string;
  timeClosed: string;
  legs: string;
  pl: number;
  /** Opening premium in dollars for one contract (Option Omega's Premium column). */
  premium: number;
  /** Opening plus closing commissions and fees. */
  commissions: number;
  /** Whether pl is net of commissions (Option Omega) or gross. */
  plNetOfFees: boolean;
  contracts: number;
  reasonForClose?: string;
}

export interface FillAuditArtifactThresholds {
  widthOverMid: number;
  midJump: number;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
const LEG_RE =
  /^(\d+)\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d+(?:\.\d+)?)\s+([CP])\s+(STO|BTO)\s+(\d+(?:\.\d+)?)$/i;
const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * Option Omega legs ("1 Apr 24 3345 C STO 78.25 | 1 May 29 3350 C BTO 94.10").
 * An expiry takes the open date's year, or the next year when it would fall
 * before the open date. Null when a segment is not in that format.
 */
export function parseFillAuditLegs(legs: string, dateOpened: string): FillAuditLeg[] | null {
  if (!legs || !legs.trim()) return null;
  const out: FillAuditLeg[] = [];
  for (const segment of legs.split("|")) {
    const m = segment.trim().match(LEG_RE);
    const month = m ? MONTHS[m[2].toLowerCase()] : undefined;
    if (!m || month === undefined) return null;
    const monthDay = `${pad2(month)}-${pad2(Number(m[3]))}`;
    const year = Number(dateOpened.slice(0, 4)) + (monthDay < dateOpened.slice(5) ? 1 : 0);
    out.push({
      contracts: Number(m[1]),
      expiry: `${year}-${monthDay}`,
      strike: Number(m[4]),
      right: m[5].toUpperCase() as "C" | "P",
      side: m[6].toUpperCase() as "BTO" | "STO",
      fill: Number(m[7]),
    });
  }
  return out;
}

/** OCC ticker as the quote store holds it: ROOT + yymmdd + C|P + strike x 1000 (8 digits). */
export function fillAuditTicker(root: string, leg: FillAuditLeg): string {
  const strike = String(Math.round(leg.strike * 1000)).padStart(8, "0");
  return `${root}${leg.expiry.slice(2, 4)}${leg.expiry.slice(5, 7)}${leg.expiry.slice(8, 10)}${leg.right}${strike}`;
}

/** FNV-1a, 32 bit, over the UTF-16 code units of `s`. */
export function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export interface FillAuditSampleRule {
  seed: number;
  random: number;
  worstDays: number;
  bestDays: number;
}

/**
 * Draw the sample from trades `{key, dateClosed, pl}` (key unique per trade):
 * `random` trades in ascending order of fnv1a32(`${seed}:${key}`) (ties by
 * key), plus every trade of the `worstDays` lowest and `bestDays` highest
 * closing days by summed P/L (ties by date). Returns key -> how it was drawn.
 */
export function drawFillAuditSample(
  trades: { key: string; dateClosed: string; pl: number }[],
  rule: FillAuditSampleRule,
): Map<string, FillAuditDrawn[]> {
  const out = new Map<string, FillAuditDrawn[]>();
  const add = (key: string, how: FillAuditDrawn) => {
    const list = out.get(key) ?? [];
    if (!list.includes(how)) list.push(how);
    out.set(key, list);
  };
  const hashed = trades.map((t) => ({ key: t.key, h: fnv1a32(`${rule.seed}:${t.key}`) }));
  hashed.sort((a, b) => a.h - b.h || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const t of hashed.slice(0, rule.random)) add(t.key, "random");
  const byDay = new Map<string, number>();
  for (const t of trades) byDay.set(t.dateClosed, (byDay.get(t.dateClosed) ?? 0) + t.pl);
  const days = [...byDay.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  const worst = new Set(days.slice(0, rule.worstDays).map((d) => d[0]));
  const best = new Set(
    [...days]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, rule.bestDays)
      .map((d) => d[0]),
  );
  for (const t of trades) {
    if (worst.has(t.dateClosed)) add(t.key, "worstDay");
    if (best.has(t.dateClosed)) add(t.key, "bestDay");
  }
  return out;
}

export interface FillAuditTarget {
  /** percentage of the premium, or dollars per share of premium (Option Omega's FixedAmount). */
  type: "percentage" | "fixedAmount";
  value: number;
  /** A target close above this multiple of the target amount is listed. */
  maxMultiple: number;
}

export interface FillAuditOvershoot {
  dateOpened: string;
  timeOpened: string;
  dateClosed: string;
  timeClosed: string;
  legs: string;
  premium: number;
  pl: number;
  /** Dollars per contract the target stands for on this trade. */
  targetAmount: number;
  /** P/L before fees per contract over targetAmount. */
  multiple: number;
}

const TARGET_REASON = /profit target/i;

/**
 * Trades closed by the profit target far beyond it. Such a close filled at a price the
 * target does not explain: a bad quote, or a gap between two quotes. Needs the trade log
 * only, so it covers every trade, not a sample. `unusable` counts target closes without
 * a premium to take the percentage of.
 */
export function findTargetOvershoots(
  trades: FillAuditTrade[],
  target: FillAuditTarget,
): { targetCloses: number; unusable: number; overshoots: FillAuditOvershoot[] } {
  const closes = trades.filter((t) => TARGET_REASON.test(t.reasonForClose ?? ""));
  let unusable = 0;
  const overshoots: FillAuditOvershoot[] = [];
  for (const t of closes) {
    const targetAmount =
      target.type === "percentage"
        ? (target.value / 100) * Math.abs(t.premium)
        : target.value * 100;
    const perContract = (t.pl + (t.plNetOfFees ? t.commissions : 0)) / t.contracts;
    if (!(targetAmount > 0) || !Number.isFinite(perContract)) {
      unusable++;
      continue;
    }
    const multiple = perContract / targetAmount;
    if (multiple > target.maxMultiple)
      overshoots.push({
        dateOpened: t.dateOpened,
        timeOpened: t.timeOpened,
        dateClosed: t.dateClosed,
        timeClosed: t.timeClosed,
        legs: t.legs,
        premium: t.premium,
        pl: t.pl,
        targetAmount: Number(targetAmount.toFixed(2)),
        multiple: Number(multiple.toFixed(2)),
      });
  }
  overshoots.sort((a, b) => b.multiple - a.multiple);
  return { targetCloses: closes.length, unusable, overshoots };
}

const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
/** Round to 4 decimals on the exact binary value (as Python's round). */
const r4 = (x: number) => Number(x.toFixed(4));
const quoted = (
  q: FillAuditMinute | undefined,
): q is FillAuditMinute & { bid: number; ask: number } =>
  q !== undefined && fin(q.bid) && fin(q.ask);
const midOf = (q: FillAuditMinute & { bid: number; ask: number }) =>
  fin(q.mid) ? q.mid : (q.bid + q.ask) / 2;
const hhmm = (t: string) => t.slice(0, 5);

/**
 * The quote a fill is compared with: the minute `time` itself, or with
 * `orEarlier` the last quoted minute at or before it (an exit at the 16:00
 * close, when the store's last minute is earlier). Its mid jump is against the
 * last quoted minute before it.
 */
export function fillAuditQuoteAt(
  minutes: FillAuditMinute[],
  time: string,
  orEarlier: boolean,
): {
  minute: string;
  bid: number;
  ask: number;
  mid: number;
  midJumpVsPrevMinute: number | null;
} | null {
  const sorted = [...minutes].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  let k = sorted.findIndex((q) => q.time === time && quoted(q));
  if (k < 0 && orEarlier)
    for (let i = 0; i < sorted.length; i++) if (sorted[i].time <= time && quoted(sorted[i])) k = i;
  if (k < 0) return null;
  const q = sorted[k] as FillAuditMinute & { bid: number; ask: number };
  const mid = r4(midOf(q)); // the stored mid, or the computed one, to 4 decimals
  let prev: number | null = null;
  for (let i = k - 1; i >= 0 && prev === null; i--) {
    const p = sorted[i];
    const pm = fin(p.mid) ? p.mid : quoted(p) ? midOf(p) : null;
    if (pm !== null && pm !== 0) prev = pm;
  }
  return {
    minute: q.time,
    bid: q.bid,
    ask: q.ask,
    mid,
    midJumpVsPrevMinute: prev === null ? null : r4(mid / prev - 1),
  };
}

/** The artifact reasons of one leg quote at a fill minute (empty when clean). */
export function fillAuditArtifactReasons(
  q: { bid: number; ask: number; mid: number; midJumpVsPrevMinute: number | null },
  t: FillAuditArtifactThresholds,
): string[] {
  const why: string[] = [];
  const width = q.ask - q.bid;
  const mid = Math.abs(q.mid);
  if (q.bid <= 0 || q.ask <= 0 || q.bid > q.ask)
    why.push(`bid/ask ${q.bid}/${q.ask} zero or crossed`);
  else if (!(width <= t.widthOverMid * mid))
    why.push(
      `width ${width.toFixed(2)} is ${((100 * width) / mid).toFixed(1)}% of the mid ${mid.toFixed(2)}`,
    );
  if (q.midJumpVsPrevMinute !== null && Math.abs(q.midJumpVsPrevMinute) > t.midJump)
    why.push(`mid moved ${(100 * q.midJumpVsPrevMinute).toFixed(1)}% against the minute before`);
  return why;
}

const SIGN = { BTO: 1, STO: -1 } as const;
const EXPIRY_REASON = /expir|exercis/i;

export interface FillAuditTradeOptions {
  /** Ticker per leg (same order as the parsed legs). */
  tickers: string[];
  /** Quoted minutes per ticker on the open date, up to the entry minute. */
  entryMinutes: Map<string, FillAuditMinute[]>;
  /** Quoted minutes per ticker on the close date, up to the exit minute. */
  exitMinutes: Map<string, FillAuditMinute[]>;
  /** The underlying's minute bar at the exit minute, or null. */
  exitBar: FillAuditBar | null;
  underlying: string;
  quotePartitions: string[];
  tolerancePerShare: number;
  artifact: FillAuditArtifactThresholds;
}

/** One sampled trade's audit record. */
export function auditFillTrade(
  t: FillAuditTrade,
  drawnAs: FillAuditDrawn[],
  legs: FillAuditLeg[],
  o: FillAuditTradeOptions,
): Record<string, unknown> {
  const base = {
    dateOpened: t.dateOpened,
    dateClosed: t.dateClosed,
    timeOpened: t.timeOpened,
    timeClosed: t.timeClosed,
    legs: t.legs,
    pl: t.pl,
    reasonForClose: t.reasonForClose ?? null,
    drawnAs,
  };
  const entryT = hhmm(t.timeOpened);
  const exitT = hhmm(t.timeClosed);
  const atClose = exitT >= "16:00";
  const entry = o.tickers.map((tk) =>
    fillAuditQuoteAt(o.entryMinutes.get(tk) ?? [], entryT, false),
  );
  const exitExact = o.tickers.map((tk) =>
    fillAuditQuoteAt(o.exitMinutes.get(tk) ?? [], exitT, false),
  );
  const exit = o.tickers.map(
    (tk, i) =>
      exitExact[i] ?? (atClose ? fillAuditQuoteAt(o.exitMinutes.get(tk) ?? [], exitT, true) : null),
  );
  // Only a leg expiring on the exit day can settle: at an expiry exit, or at the close when it has no quote.
  const settles = legs.map(
    (l, i) =>
      l.expiry === t.dateClosed &&
      (EXPIRY_REASON.test(t.reasonForClose ?? "") || (atClose && exitExact[i] === null)),
  );
  const missing: string[] = [];
  legs.forEach((_, i) => {
    if (!entry[i]) missing.push(`${o.tickers[i]} entry`);
    if (!exit[i] && !settles[i]) missing.push(`${o.tickers[i]} exit`);
  });
  const settled = legs.map((_, i) => i).filter((i) => settles[i]);
  if (missing.length || settled.length >= legs.length || settled.length > 1) {
    const why = missing.length
      ? `no finite bid/ask in ${o.quotePartitions.join(", ")} at: ${missing.join(", ")}`
      : `${settled.length} of ${legs.length} legs settle at expiry: no single settled leg and a sale to audit`;
    return { ...base, legsQuoted: false, notQuoted: why };
  }
  const tol = o.tolerancePerShare;
  const findings: Record<string, unknown>[] = [];
  const artifacts: Record<string, unknown>[] = [];
  const flag = (at: string, leg: string, q: NonNullable<(typeof entry)[number]>) => {
    const why = fillAuditArtifactReasons(q, o.artifact);
    if (why.length) artifacts.push({ at, leg, why });
  };
  legs.forEach((l, i) => {
    const q = entry[i]!;
    findings.push({
      leg: o.tickers[i],
      at: "entry",
      fill: l.fill,
      bid: q.bid,
      ask: q.ask,
      mid: q.mid,
      midJumpVsPrevMinute: q.midJumpVsPrevMinute,
      fillMinusMid: r4(l.fill - q.mid),
      outsideQuotes: !(q.bid - tol <= l.fill && l.fill <= q.ask + tol),
    });
    flag("entry", o.tickers[i], q);
  });
  const fees = t.plNetOfFees ? t.commissions : 0;
  const net = r4((t.pl + fees) / t.contracts / 100 - t.premium / 100);
  const live = legs.map((_, i) => i).filter((i) => !settles[i]);
  const weight = (i: number) => legs[i].contracts / t.contracts;
  const sum = (f: (i: number) => number) => live.reduce((s, i) => s + weight(i) * f(i), 0);
  const nat = sum(
    (i) => SIGN[legs[i].side] * (SIGN[legs[i].side] > 0 ? exit[i]!.bid : exit[i]!.ask),
  );
  const best = sum(
    (i) => SIGN[legs[i].side] * (SIGN[legs[i].side] > 0 ? exit[i]!.ask : exit[i]!.bid),
  );
  const midc = sum((i) => SIGN[legs[i].side] * exit[i]!.mid);
  const fx: Record<string, unknown> = { at: "exit", netCredit: net };
  let settledAtExit: Record<string, unknown> | undefined;
  let credit: number | null = net;
  let range: [number, number] = [net, net];
  if (settled.length === 1) {
    const s = legs[settled[0]];
    const intrinsic = (S: number) => Math.max(0, s.right === "C" ? S - s.strike : s.strike - S);
    const bar = o.exitBar;
    settledAtExit = {
      leg: o.tickers[settled[0]],
      expiry: s.expiry,
      value: bar ? Number(intrinsic(bar.close).toFixed(2)) : null,
      source: bar
        ? `intrinsic from the ${o.underlying} ${exitT} bar (close ${bar.close}, low-high ${bar.low}-${bar.high})`
        : `no ${o.underlying} bar in TradeBlocks for that minute: value unknown, the sale is not compared`,
    };
    if (bar) {
      // the settled leg's closing cash: a short is bought back at its value (credit - value), a long sold (+ value)
      const sg = SIGN[s.side] * weight(settled[0]);
      const lo = Math.min(intrinsic(bar.low), intrinsic(bar.high));
      const hi = Math.max(intrinsic(bar.low), intrinsic(bar.high));
      credit = net - sg * intrinsic(bar.close);
      const a = net - sg * lo;
      const b = net - sg * hi;
      range = [Math.min(a, b), Math.max(a, b)];
      fx.saleCredit = r4(credit);
      fx.saleCreditRange = [r4(range[0]), r4(range[1])];
    } else {
      credit = null;
      fx.saleCredit = null;
    }
  }
  fx.naturalCredit = r4(nat);
  fx.midCredit = r4(midc);
  fx.bestCredit = r4(best);
  if (credit !== null) {
    const n = live.reduce((s, i) => s + weight(i), 0);
    fx.creditMinusMid = r4(credit - midc);
    fx.outsideQuotes = !(range[1] >= nat - tol * n && range[0] <= best + tol * n);
  }
  const legQuote = (i: number) => ({
    bid: exit[i]!.bid,
    ask: exit[i]!.ask,
    mid: exit[i]!.mid,
    midJumpVsPrevMinute: exit[i]!.midJumpVsPrevMinute,
    ...(exit[i]!.minute !== exitT ? { quoteMinute: exit[i]!.minute } : {}),
  });
  if (live.length === 1) Object.assign(fx, { leg: o.tickers[live[0]], ...legQuote(live[0]) });
  else fx.legQuotes = Object.fromEntries(live.map((i) => [o.tickers[i], legQuote(i)]));
  for (const i of live) flag("exit", o.tickers[i], exit[i]!);
  findings.push(fx);
  return {
    ...base,
    legsQuoted: true,
    ...(settledAtExit ? { settledAtExit } : {}),
    findings,
    artifacts,
  };
}
