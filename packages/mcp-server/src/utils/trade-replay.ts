/**
 * Trade Replay Pure Logic Module
 *
 * OCC ticker construction, tradelog legs string parsing, multi-leg P&L path
 * computation with HL2 mark pricing, and MFE/MAE calculation.
 *
 * All functions are pure — no fetch, no DuckDB.
 */

import type { BarRow } from "./market-provider.ts";
import type { QuoteRow } from "../market/stores/types.ts";
import { isXnysSessionDate } from "../market/provenance/xnys-session-calendar.ts";
import { computeLegGreeks, type GreeksResult } from "./black-scholes.ts";
import { addMoney, fromMoney, legPnlMoney, type Money } from "./money.ts";
import { OPTION_QUOTE_MID_GREEKS_GAMMA_SOURCE } from "./providers/thetadata/quote-mid-greeks.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A parsed leg from a tradelog "legs" string (before OCC ticker resolution). */
export interface ParsedLeg {
  root: string; // "SPY", "SPX", "SPXW"
  strike: number; // Numeric strike price
  type: "C" | "P"; // Call or Put
  quantity: number; // +1 or -1 (direction derived from position in spread)
}

/** A fully resolved leg ready for replay (after OCC ticker construction). */
export interface ReplayLeg {
  occTicker: string; // Full OCC ticker for Massive API fetch
  quantity: number; // Positive = long, negative = short
  entryPrice: number; // Per-contract entry price
  multiplier: number; // 100 for standard equity/index options
}

/** A single point on the strategy P&L path. */
export interface PnlPoint {
  timestamp: string; // "YYYY-MM-DD HH:MM" ET
  strategyPnl: number; // Combined P&L across all legs at this minute
  legPrices: number[]; // Mark price for each leg at this minute (bid/ask mid or HL2 fallback)
  underlyingPrice?: number; // Underlying price used for greeks / decomposition at this timestamp
  // Per-leg greeks (Phase 69) — array parallel to legPrices
  legGreeks?: GreeksResult[];
  // Net position greeks — quantity-weighted aggregation across legs
  netDelta?: number | null;
  netGamma?: number | null;
  netTheta?: number | null;
  netVega?: number | null;
  // IVP from canonical market datasets (typically VIX ticker rows in market.enriched)
  ivp?: number | null;
  // True when all legs have synchronized quotes at this minute; false when one or more
  // legs lack a fresh quote. Triggers like profitTarget gate hit-counting on this so
  // unsynchronized bars don't count toward confirmation and don't reset the counter.
  // When undefined (no producer populates the field) consumers treat the bar as synchronized.
  // TODO: populated by a future quote-sync detector — currently forward-compat only.
  allLegsSync?: boolean;
}

/** Configuration for greeks computation in P&L path. */
export interface GreeksConfig {
  underlyingPrices: Map<string, number>; // timestamp -> underlying price
  legs: Array<{ strike: number; type: "C" | "P"; expiryDate: string }>; // per-leg BS inputs
  riskFreeRate: number; // e.g. 0.045
  dividendYield: number; // e.g. 0.015 for SPX, 0 otherwise
  ivpByDate?: Map<string, number>; // date -> IVP value
  /** Sorted intraday timestamps from underlyingPrices for nearest-timestamp binary search. */
  sortedTimestamps?: string[];
}

/** Complete replay result with P&L path, MFE/MAE, and metadata. */
export interface ReplayResult {
  pnlPath: PnlPoint[];
  mfe: number; // Max of strategyPnl series
  mae: number; // Min of strategyPnl series
  mfeTimestamp: string; // When MFE occurred
  maeTimestamp: string; // When MAE occurred
  totalPnl: number; // Final P&L at last bar
  totalBars?: number; // Total minute bars before format filtering
  legs: ReplayLeg[]; // The legs that were replayed
  greeksWarning?: string | null; // D-12: warning when >50% of leg-timestamps have null greeks
  riskFreeRate?: number; // decimal rate the leg IVs were solved with (decomposition must reprice with the same)
  /**
   * Underlying price the greeks use: "minute_open" on dates whose option quotes
   * are known to be taken at the start of the minute, "bar_mark" (bid/ask mid or
   * (high + low) / 2) otherwise, "mixed" when the replay holds both kinds of
   * date, "daily_bar" when only daily underlying bars are stored.
   */
  spotBasis?: "minute_open" | "bar_mark" | "mixed" | "daily_bar";
  /** Leg-minutes whose greeks are flagged `adjusted` (IV solved at the lower bound). */
  adjustedLegPoints?: number;
  /** Days in the replay on which the market closed early; `notes` explains each. */
  earlyCloses?: string[];
  /** What a reader of the greeks and marks needs to know about this replay's inputs. */
  notes?: string[];
}

// ---------------------------------------------------------------------------
// markPrice
// ---------------------------------------------------------------------------

/**
 * Prefer (bid+ask)/2 when both are present and non-zero; fall back to HL2.
 *
 * When providers supply bid/ask data (e.g., option chains), the midpoint is a
 * more accurate mark price than HL2. This is opt-in — existing data without
 * bid/ask continues to use HL2 identically.
 *
 * Guards against broken exchange quotes (crossed bid>ask; blown ask>10×bid
 * with mid>$1) by falling back to HL2.
 */
export function markPrice(bar: Pick<BarRow, "high" | "low" | "bid" | "ask">): number {
  const { bid, ask } = bar;
  const hl2 = (bar.high + bar.low) / 2;
  if (bid != null && ask != null && (bid > 0 || ask > 0)) {
    if (bid > 0 && ask > 0) {
      if (bid > ask) return hl2;
      if (ask > 10 * bid && (bid + ask) / 2 > 1) return hl2;
    }
    return (bid + ask) / 2;
  }
  return hl2;
}

// ---------------------------------------------------------------------------
// isUsableQuote
// ---------------------------------------------------------------------------

/**
 * First minute of the regular session that counts as analysis input ("HH:MM" ET).
 *
 * The 09:30 and 09:31 option quotes are the opening rotation: bids and asks
 * are still being established and are frequently reported as 0/0 or as
 * placeholder widths. They are never used as replay input.
 */
export const SESSION_OPEN_CUTOFF = "09:32";

/** Per-share margin above the European lower bound at which a below-bound mid is IV-solved. */
export const IV_BOUND_EPSILON = 0.01;

/**
 * Largest gap below the lower bound that is still treated as timing noise
 * between quote and spot: 0.05% of the spot (3 points at SPX 6000), at least
 * $0.05. A mid further below is a bad quote or a bad spot, so it gets no IV.
 */
export const IV_BOUND_MAX_GAP_OF_SPOT = 0.0005;
export const IV_BOUND_MAX_GAP_FLOOR = 0.05;

/**
 * Highest ask (per share) at which a quote with bid exactly 0 is still usable:
 * a no-bid quote on a near-worthless contract (see {@link isUsableQuote}).
 */
export const NO_BID_MAX_ASK = 0.1;

/**
 * Highest mid (per share) of a leg's last two-sided quote after which a no-bid
 * quote is believed. Above it the leg was worth something a moment ago, so a
 * sudden bid 0 / ask 0.05 is as likely a broken row as a price.
 */
export const NO_BID_MAX_PRIOR_MID = 0.25;

/**
 * Decide whether a minute quote row may enter a replay path.
 *
 * Drops rows timestamped before {@link SESSION_OPEN_CUTOFF} and rows where
 * either side is missing or non-positive. A quote is usable only when
 * bid > 0 AND ask > 0. A zero side is a missing quote, not a price: a 0/0
 * row marks the leg at $0, and a one-sided row (bid 0 / ask > 0 or the
 * reverse) marks it at half the surviving side, which is just as fabricated —
 * a bid 0 / ask 180 print on a leg trading near 145 mid-marks at 90 and
 * fabricates a swing of the whole position value in one minute. In stored SPX
 * quote partitions one-sided zero rows are several times more common than
 * 0/0 rows, so the one-sided case is the dominant source of phantom swings.
 * Callers rely on the forward-fill in `computeStrategyPnlPath` to carry the
 * previous usable mark across the dropped minute.
 *
 * One exception: a no-bid quote on a near-worthless contract (bid exactly 0,
 * 0 < ask <= {@link NO_BID_MAX_ASK}) is usable and marks at ask/2. That is the
 * normal two-sided market of a far out-of-the-money wing (e.g. a 0DTE SPX
 * long call 100 points out, bid 0 / ask 0.05 all day); its value lies in
 * [0, ask], so the mark error is at most ask/2 per share. Without it such a
 * leg has no usable quote for the whole session and the entire trade cannot
 * be replayed, which drops exactly the calm days from any replay-based study.
 * The cap keeps the phantom-swing case above (bid 0 / ask 180) unusable.
 * This check sees one row only; {@link usableLegQuotes} also compares a no-bid
 * row with the leg's last two-sided price.
 *
 * `timestamp` is "YYYY-MM-DD HH:MM" ET (or bare "HH:MM"); the comparison is
 * lexical on the "HH:MM" part, so any HH:MM[:SS] suffix normalises correctly.
 */
export function isUsableQuote(q: {
  timestamp: string;
  bid: number | null | undefined;
  ask: number | null | undefined;
}): boolean {
  const parts = q.timestamp.trim().split(" ");
  const time = (parts.length > 1 ? parts[1] : parts[0]).slice(0, 5);
  if (time < SESSION_OPEN_CUTOFF) return false;
  const bidOk = typeof q.bid === "number" && Number.isFinite(q.bid) && q.bid > 0;
  const askOk = typeof q.ask === "number" && Number.isFinite(q.ask) && q.ask > 0;
  if (bidOk && askOk) return true;
  return askOk && q.bid === 0 && (q.ask as number) <= NO_BID_MAX_ASK;
}

/**
 * The rows of one leg, in time order, that may enter a replay path.
 *
 * Applies {@link isUsableQuote} and, for a no-bid row, one more condition: the
 * leg's last usable two-sided quote had a mid of at most
 * {@link NO_BID_MAX_PRIOR_MID}, or there was none yet. Otherwise a single
 * bid 0 / ask 0.05 row on an in-the-money leg would mark it at $0.025 for that
 * minute. Rejected rows are counted; the previous mark is carried over them.
 */
export function usableLegQuotes(rows: readonly QuoteRow[]): {
  quotes: QuoteRow[];
  rejectedNoBidRows: number;
} {
  const quotes: QuoteRow[] = [];
  let rejectedNoBidRows = 0;
  let lastTwoSidedMid: number | null = null;
  for (const row of rows) {
    if (!isUsableQuote(row)) continue;
    if (row.bid > 0) {
      lastTwoSidedMid = (row.bid + row.ask) / 2;
    } else if (lastTwoSidedMid !== null && lastTwoSidedMid > NO_BID_MAX_PRIOR_MID) {
      rejectedNoBidRows++;
      continue;
    }
    quotes.push(row);
  }
  return { quotes, rejectedNoBidRows };
}

// ---------------------------------------------------------------------------
// quoteMinuteTiming
// ---------------------------------------------------------------------------

/** When inside its minute a stored quote was taken. */
export type QuoteMinuteTiming = "start" | "end" | "unknown";

/**
 * When inside the minute one contract's quotes for one date were taken, from
 * the provenance stored with them.
 *
 * ThetaData's 1-minute quotes are snapshots at the start of the minute; Massive
 * keeps the last quote of the minute, or the minute bar's close on lower tiers
 * (`synth_close`). `source: "nbbo"` is written for both, so it decides nothing.
 * Only greeks provenance names ThetaData, and not on every row, but a contract's
 * date is always written by one provider in one go, so one row speaks for all.
 * Anything else is "unknown", never assumed to be the start.
 */
export function quoteMinuteTiming(rows: readonly QuoteRow[]): QuoteMinuteTiming {
  let start = false;
  for (const row of rows) {
    if (row.source === "synth_close" || row.greeks_source === "massive") return "end";
    if (
      row.greeks_source === "thetadata" ||
      row.gamma_source === OPTION_QUOTE_MID_GREEKS_GAMMA_SOURCE
    ) {
      start = true;
    }
  }
  return start ? "start" : "unknown";
}

/** Operator setting: what "unknown" quotes of this data store are. */
export const UNKNOWN_QUOTE_TIMING_ENV = "TRADEBLOCKS_UNKNOWN_QUOTE_TIMING";

/**
 * Whether the operator declares that quotes without provider provenance were
 * taken at the start of the minute (`start`), e.g. a ThetaData archive import.
 * Read per call. Unset or empty: false. Any other value is an error, never a
 * silent fallback. Quotes whose provenance names another timing are unaffected.
 */
export function unknownQuotesAreMinuteStart(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[UNKNOWN_QUOTE_TIMING_ENV];
  if (raw === undefined || raw.trim() === "") return false;
  if (raw.trim() === "start") return true;
  throw new Error(
    `${UNKNOWN_QUOTE_TIMING_ENV} must be "start", got ${JSON.stringify(raw)}; unset it to keep ` +
      "quotes of unknown timing on the underlying bar's mark",
  );
}

// ---------------------------------------------------------------------------
// Leg quote resolution (SPX root → SPXW PM series)
// ---------------------------------------------------------------------------

const SPX_OCC_RE = /^SPX(\d{2})(\d{2})(\d{2})([CP]\d{8})$/;

/**
 * Whether `expiry` (YYYY-MM-DD) can be the AM-settled SPX monthly expiration:
 * the third Friday of its month, or the Thursday before it when that Friday is
 * an exchange holiday. Outside the bundled XNYS calendar the holiday cannot be
 * checked, so that Thursday counts as a possible monthly expiration.
 */
export function isPossibleSpxAmMonthlyExpiry(expiry: string): boolean {
  const [year, month, day] = expiry.split("-").map(Number);
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const thirdFriday = 1 + ((5 - firstWeekday + 7) % 7) + 14;
  if (day === thirdFriday) return true;
  if (day !== thirdFriday - 1) return false;
  const friday = `${expiry.slice(0, 8)}${String(thirdFriday).padStart(2, "0")}`;
  try {
    return !isXnysSessionDate(friday);
  } catch (error) {
    if (error instanceof RangeError) return true;
    throw error;
  }
}

/**
 * How an `SPX`-root OCC ticker relates to the PM-settled `SPXW` series.
 *
 * The `SPX` root lists only the AM-settled monthly contract. Every other SPX
 * expiration (weeklies, dailies) is a PM-settled contract listed only as
 * `SPXW`, so for those expirations the `SPXW` ticker names the one contract an
 * `SPX`-root leg can mean. On a possible monthly expiration the two roots are
 * different contracts, so an explicit `SPX` leg is never interchanged with
 * `SPXW`; an Option Omega tradelog leg names `SPXW` there instead (see
 * {@link ooLegOccTicker}).
 */
export type SpxPmSeries =
  | { kind: "not-spx" }
  | { kind: "pm-series"; occTicker: string }
  | { kind: "am-monthly"; occTicker: string; expiry: string };

export function spxPmSeries(occTicker: string): SpxPmSeries {
  const match = occTicker.match(SPX_OCC_RE);
  if (!match) return { kind: "not-spx" };
  const [, yy, mm, dd, contract] = match;
  const pmTicker = `SPXW${yy}${mm}${dd}${contract}`;
  const expiry = `20${yy}-${mm}-${dd}`;
  return isPossibleSpxAmMonthlyExpiry(expiry)
    ? { kind: "am-monthly", occTicker: pmTicker, expiry }
    : { kind: "pm-series", occTicker: pmTicker };
}

function describeQuoteRows(rows: readonly QuoteRow[] | undefined): string {
  if (!rows || rows.length === 0) return "no quote rows in the local cache";
  return (
    `${rows.length} quote rows, none usable ` +
    `(bid and ask must both be positive, or bid 0 with ask at most ${NO_BID_MAX_ASK}, ` +
    `at or after ${SESSION_OPEN_CUTOFF} ET)`
  );
}

/**
 * Choose the usable quotes that replay one leg, or name why there are none.
 *
 * The leg's own ticker wins whenever it has a usable quote. An `SPX`-root leg
 * on a PM-series expiration falls back to its `SPXW` ticker (see
 * {@link spxPmSeries}); the returned `occTicker` is the contract replayed.
 * `quotesByOcc` must already hold the reads for every ticker consulted here.
 */
export function chooseLegQuotes(
  occTicker: string,
  quotesByOcc: ReadonlyMap<string, readonly QuoteRow[]>,
): { occTicker: string; quotes: QuoteRow[]; rejectedNoBidRows?: number } | { unavailable: string } {
  const choose = (ticker: string, rows: readonly QuoteRow[] | undefined) => {
    const { quotes, rejectedNoBidRows } = usableLegQuotes(rows ?? []);
    if (quotes.length === 0) return null;
    return {
      occTicker: ticker,
      quotes,
      ...(rejectedNoBidRows > 0 ? { rejectedNoBidRows } : {}),
    };
  };
  const own = quotesByOcc.get(occTicker);
  const ownChoice = choose(occTicker, own);
  if (ownChoice) return ownChoice;

  const reason = `${occTicker}: ${describeQuoteRows(own)}`;
  const pm = spxPmSeries(occTicker);
  if (pm.kind === "pm-series") {
    const pmRows = quotesByOcc.get(pm.occTicker);
    const pmChoice = choose(pm.occTicker, pmRows);
    if (pmChoice) return pmChoice;
    return {
      unavailable:
        `${reason}; ${pm.occTicker}, the PM-settled contract listed for that expiration: ` +
        describeQuoteRows(pmRows),
    };
  }
  if (pm.kind === "am-monthly") {
    return {
      unavailable:
        `${reason}; ${pm.expiry} is the AM-settled SPX monthly expiration, so the PM-settled ` +
        `${pm.occTicker} is a different contract and is not substituted ` +
        `(replay explicit legs with ticker "SPXW" if that is the contract traded)`,
    };
  }
  return { unavailable: reason };
}

/**
 * The OCC ticker an Option Omega tradelog leg replays.
 *
 * Option Omega records the underlying as `SPX` for every SPX trade and fills
 * those legs from the PM-settled `SPXW` series, on the AM-settled monthly
 * expiration too: its third-Friday fills equal the `SPXW` mid at the entry
 * minute, not the `SPX` monthly's. So on a possible monthly expiration the leg
 * names the `SPXW` contract directly. Every other ticker is returned
 * unchanged, and {@link chooseLegQuotes} still resolves an `SPX`-root leg on a
 * PM-series expiration to `SPXW`.
 */
export function ooLegOccTicker(
  root: string,
  expiry: string,
  type: "C" | "P",
  strike: number,
): string {
  const occTicker = buildOccTicker(root, expiry, type, strike);
  const pm = spxPmSeries(occTicker);
  return pm.kind === "am-monthly" ? pm.occTicker : occTicker;
}

// ---------------------------------------------------------------------------
// findNearestTimestamp
// ---------------------------------------------------------------------------

/**
 * Find the nearest timestamp in a sorted array within tolerance (seconds).
 * Uses binary search for O(log n) performance.
 *
 * Timestamps are compared by minutes-since-midnight (HH:MM format).
 * Returns undefined if no timestamp is within the tolerance.
 *
 * Per D-07/D-08: Tolerates up to 60s mismatch between option and underlying bars.
 */
export function findNearestTimestamp(
  sortedTimestamps: string[],
  target: string,
  toleranceSec: number = 60,
): string | undefined {
  if (sortedTimestamps.length === 0) return undefined;

  const targetMin = timestampToMinutes(target);
  if (targetMin === null) return undefined;

  let lo = 0,
    hi = sortedTimestamps.length - 1;
  let bestIdx = 0;
  let bestDiff = Infinity;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midMin = timestampToMinutes(sortedTimestamps[mid]);
    if (midMin === null) {
      lo = mid + 1;
      continue;
    }

    const diff = Math.abs(midMin - targetMin);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = mid;
    }
    if (midMin < targetMin) lo = mid + 1;
    else if (midMin > targetMin) hi = mid - 1;
    else break; // exact match
  }

  // bestDiff is in minutes; convert tolerance from seconds
  return bestDiff <= toleranceSec / 60 ? sortedTimestamps[bestIdx] : undefined;
}

function timestampToMinutes(ts: string): number | null {
  const timePart = ts.split(" ")[1];
  if (!timePart) return null;
  const [h, m] = timePart.split(":").map(Number);
  if (isNaN(h) || isNaN(m)) return null;
  return h * 60 + m;
}

// ---------------------------------------------------------------------------
// parseLegsString
// ---------------------------------------------------------------------------

// Compact format with root: "SPY 470C", "SPX 4500P", "SPY 0.50C"
const COMPACT_LEG_RE = /^([A-Z]+)\s+(\d+(?:\.\d+)?)\s*(C|P)$/i;

// Compact format without root (subsequent legs in spreads): "465C", "500C"
const COMPACT_NO_ROOT_RE = /^(\d+(?:\.\d+)?)\s*(C|P)$/i;

// Verbose format: "SPY Jan25 470 Call", "SPX Feb25 4500 Put"
const VERBOSE_LEG_RE = /^([A-Z]+)\s+\w+\s+(\d+(?:\.\d+)?)\s+(Call|Put)$/i;

// Option Omega format: "{contracts} {Mon} {day} {strike} {P|C} {STO|BTO} {price}"
// Example: "397 Mar 12 6610 P STO 35.85"
// Captures: (1)contracts (2)month (3)day (4)strike (5)C|P (6)STO|BTO (7)price
const OO_LEG_RE =
  /^(\d+)\s+(\w+)\s+(\d+)\s+(\d+(?:\.\d+)?)\s+(C|P)\s+(STO|BTO|STC|BTC)\s+(\d+(?:\.\d+)?)$/i;

/** Extended parsed leg with entry price from OO format. */
export interface ParsedLegOO extends ParsedLeg {
  entryPrice?: number; // Fill price from OO leg (e.g., 35.85)
  contracts?: number; // Contract count from OO leg
  expiryHint?: string; // "Mon DD" from OO format (e.g., "Mar 12") for multi-expiry strategies
}

/**
 * Parse a tradelog "legs" string into structured ParsedLeg objects.
 *
 * Supported formats:
 *   - "SPY 470C" (single leg)
 *   - "SPY 470C/465C" (two-leg spread, "/" delimiter)
 *   - "SPY 490C/500C/510C" (butterfly)
 *   - "SPY Jan25 470 Call" (verbose format)
 *   - Option Omega pipe-delimited format:
 *     "397 Mar 12 6610 P STO 35.85 | 397 Mar 12 6925 C STO 10.90 | ..."
 *     Direction: STO = short (-1), BTO = long (+1)
 *     Includes per-leg entry price and contract count
 *
 * @throws Error if legs string is empty or cannot be parsed
 */
export function parseLegsString(legsStr: string): ParsedLegOO[] {
  if (!legsStr || legsStr.trim() === "") {
    throw new Error('Cannot parse legs "" — use hypothetical mode with explicit strikes');
  }

  // Detect Option Omega pipe-delimited format
  if (legsStr.includes("|")) {
    return parseOOLegs(legsStr);
  }

  const parts = legsStr.includes("/") ? legsStr.split("/") : [legsStr];
  const legs: ParsedLegOO[] = [];
  let inheritedRoot = "";

  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i].trim();
    let root: string;
    let strike: number;
    let type: "C" | "P";

    const compactMatch = raw.match(COMPACT_LEG_RE);
    if (compactMatch) {
      root = compactMatch[1].toUpperCase();
      strike = parseFloat(compactMatch[2]);
      type = compactMatch[3].toUpperCase() as "C" | "P";
    } else {
      // Try compact without root (e.g., "465C" in "SPY 470C/465C")
      const noRootMatch = raw.match(COMPACT_NO_ROOT_RE);
      if (noRootMatch && inheritedRoot) {
        root = inheritedRoot;
        strike = parseFloat(noRootMatch[1]);
        type = noRootMatch[2].toUpperCase() as "C" | "P";
      } else {
        const verboseMatch = raw.match(VERBOSE_LEG_RE);
        if (verboseMatch) {
          root = verboseMatch[1].toUpperCase();
          strike = parseFloat(verboseMatch[2]);
          type = verboseMatch[3].toLowerCase() === "call" ? "C" : "P";
        } else {
          throw new Error(
            `Cannot parse legs "${legsStr}" — use hypothetical mode with explicit strikes`,
          );
        }
      }
    }

    // Propagate root to subsequent legs that may omit it
    if (i === 0) inheritedRoot = root;

    // First leg is bought (+1), subsequent alternate -1, +1, -1...
    const quantity = i === 0 ? 1 : i % 2 === 0 ? 1 : -1;

    legs.push({ root, strike, type, quantity });
  }

  return legs;
}

/**
 * Parse Option Omega pipe-delimited legs format.
 *
 * Each segment: "{contracts} {Mon} {day} {strike} {P|C} {STO|BTO} {price}"
 * STO = sell-to-open (short, quantity = -1), BTO = buy-to-open (long, quantity = +1)
 *
 * Dedup key includes date+strike+type to handle:
 * - Calendar spreads: same strike, different expiry (both kept)
 * - Open+close fills: same strike, same date, opposite direction (close dropped)
 */
function parseOOLegs(legsStr: string): ParsedLegOO[] {
  const segments = legsStr.split("|").map((s) => s.trim());
  const legs: ParsedLegOO[] = [];
  const seen = new Set<string>();

  for (const seg of segments) {
    const match = seg.match(OO_LEG_RE);
    if (!match) {
      throw new Error(
        `Cannot parse OO leg segment "${seg}" — use hypothetical mode with explicit strikes`,
      );
    }

    const contracts = parseInt(match[1], 10);
    const month = match[2];
    const day = match[3];
    const strike = parseFloat(match[4]);
    const type = match[5].toUpperCase() as "C" | "P";
    const direction = match[6].toUpperCase();
    const price = parseFloat(match[7]);

    // Dedup by date+strike+type: keeps calendar legs (different dates),
    // drops close fills (same date+strike+type, opposite direction)
    const key = `${month}${day}:${strike}${type}`;
    if (seen.has(key)) continue;
    seen.add(key);

    legs.push({
      root: "", // OO format doesn't include root — caller provides via trade's ticker field
      strike,
      type,
      quantity: direction === "BTO" ? 1 : -1,
      entryPrice: price,
      contracts,
      expiryHint: `${month} ${day}`,
    });
  }

  return legs;
}

// ---------------------------------------------------------------------------
// buildOccTicker
// ---------------------------------------------------------------------------

/**
 * Build an OCC-format option ticker from components.
 *
 * Format: {root}{YYMMDD}{C|P}{strike*1000 padded to 8 digits}
 *
 * Example: SPY, 2025-01-17, C, 470 -> "SPY250117C00470000"
 */
export function buildOccTicker(
  root: string,
  expiry: string,
  type: "C" | "P",
  strike: number,
): string {
  // Extract YYMMDD from "YYYY-MM-DD"
  const [yyyy, mm, dd] = expiry.split("-");
  const yy = yyyy.slice(2);

  // Strike * 1000 padded to 8 digits
  const strikeInt = Math.round(strike * 1000);
  const strikePadded = String(strikeInt).padStart(8, "0");

  return `${root}${yy}${mm}${dd}${type}${strikePadded}`;
}

// ---------------------------------------------------------------------------
// computeStrategyPnlPath
// ---------------------------------------------------------------------------

/**
 * Combine per-leg minute bars into a single strategy P&L path.
 *
 * Mark price at each minute = (bid+ask)/2 when available, else HL2 = (high + low) / 2.
 * Combined P&L = sum across legs of (currentMark - entryPrice) * quantity * multiplier.
 *
 * Only includes timestamps where ALL legs have a bar.
 * Returns empty array if any leg has no bars.
 */
export function computeStrategyPnlPath(
  legs: ReplayLeg[],
  barsByLeg: BarRow[][],
  greeksConfig?: GreeksConfig,
): PnlPoint[] {
  if (legs.length === 0 || barsByLeg.length === 0) return [];

  // Check if any leg has no bars
  for (const bars of barsByLeg) {
    if (bars.length === 0) return [];
  }

  // Build maps of timestamp -> bar for each leg
  const legMaps: Map<string, BarRow>[] = barsByLeg.map((bars) => {
    const map = new Map<string, BarRow>();
    for (const bar of bars) {
      const ts = `${bar.date} ${bar.time ?? ""}`.trim();
      map.set(ts, bar);
    }
    return map;
  });

  // Collect ALL unique timestamps across ALL legs (union, not intersection)
  const allTimestamps = new Set<string>();
  for (const bars of barsByLeg) {
    for (const bar of bars) {
      allTimestamps.add(`${bar.date} ${bar.time ?? ""}`.trim());
    }
  }
  const sortedTimestamps = [...allTimestamps].sort();

  // Build P&L path with forward-fill for missing bars
  const path: PnlPoint[] = [];
  const lastBar: (BarRow | undefined)[] = new Array(legs.length).fill(undefined);

  for (const ts of sortedTimestamps) {
    let complete = true;
    const legPrices: number[] = [];
    let strategyPnlMoney: Money = 0;

    for (let i = 0; i < legs.length; i++) {
      const bar = legMaps[i].get(ts);
      if (bar) {
        lastBar[i] = bar;
      }
      const effective = bar ?? lastBar[i];
      if (!effective) {
        complete = false;
        break;
      }
      const hl2 = markPrice(effective);
      legPrices.push(hl2);
      strategyPnlMoney = addMoney(
        strategyPnlMoney,
        legPnlMoney(hl2, legs[i].entryPrice, legs[i].quantity, legs[i].multiplier),
        "strategy P&L",
      );
    }

    if (complete) {
      const strategyPnl = fromMoney(strategyPnlMoney);
      const point: PnlPoint = { timestamp: ts, strategyPnl, legPrices };

      // Compute greeks if config provided
      if (greeksConfig) {
        // Look up underlying price — try exact timestamp, then nearest within 60s, then date-only
        let underlyingPrice = greeksConfig.underlyingPrices.get(ts);
        if (underlyingPrice === undefined && greeksConfig.sortedTimestamps) {
          const nearest = findNearestTimestamp(greeksConfig.sortedTimestamps, ts, 60);
          if (nearest) underlyingPrice = greeksConfig.underlyingPrices.get(nearest);
        }
        if (underlyingPrice === undefined) {
          const dateOnly = ts.split(" ")[0];
          underlyingPrice = greeksConfig.underlyingPrices.get(dateOnly);
        }

        if (underlyingPrice !== undefined) {
          point.underlyingPrice = underlyingPrice;
          const legGreeksArr: GreeksResult[] = [];
          let netDelta = 0,
            netGamma = 0,
            netTheta = 0,
            netVega = 0;
          let allNull = true;

          for (let j = 0; j < legs.length; j++) {
            const legCfg = greeksConfig.legs[j];
            if (!legCfg || !legCfg.expiryDate) {
              legGreeksArr.push({ delta: null, gamma: null, theta: null, vega: null, iv: null });
              continue;
            }

            // Compute fractional DTE from bar timestamp to leg expiry
            const dateStr = ts.split(" ")[0];
            const timePart = ts.split(" ")[1] ?? "09:30";
            const [eyy, emm, edd] = legCfg.expiryDate.split("-").map(Number);
            const [byy, bmm, bdd] = dateStr.split("-").map(Number);
            const [hh, min] = timePart.split(":").map(Number);

            const expiryMs = new Date(eyy, emm - 1, edd).getTime() + 16 * 60 * 60 * 1000; // 4:00 PM ET
            const barMs = new Date(byy, bmm - 1, bdd).getTime() + (hh * 60 + min) * 60 * 1000;
            const dte = (expiryMs - barMs) / (1000 * 60 * 60 * 24);

            if (dte <= 0 && dateStr === legCfg.expiryDate) {
              // At expiration the leg is its intrinsic value: delta is +1/-1 in the
              // money, 0 out of it (1/2 at the strike), the other greeks 0. No IV, so
              // the decomposition's step into expiry keeps pricing it at intrinsic.
              const itm =
                legCfg.type === "C"
                  ? Math.sign(underlyingPrice - legCfg.strike)
                  : Math.sign(legCfg.strike - underlyingPrice);
              const absDelta = itm > 0 ? 1 : itm < 0 ? 0 : 0.5;
              const g: GreeksResult = {
                delta: legCfg.type === "C" ? absDelta : -absDelta,
                gamma: 0,
                theta: 0,
                vega: 0,
                iv: null,
              };
              legGreeksArr.push(g);
              allNull = false;
              const weight = (legs[j].quantity * legs[j].multiplier) / 100;
              netDelta += g.delta! * weight;
              continue;
            }
            if (dte <= 0) {
              legGreeksArr.push({ delta: null, gamma: null, theta: null, vega: null, iv: null });
              continue;
            }

            // A mid below the European lower bound (intrinsic against the discounted
            // spot/strike) has no implied volatility. It happens to in-the-money
            // legs when spot and quote are a few seconds apart, and without an IV
            // the decomposition books the leg's whole move as residual. For a small
            // gap, solve the IV at the bound plus a cent and flag the leg; P&L keeps
            // using the real mid. A mid far below the bound is not timing noise and
            // stays without greeks. Same year length as computeLegGreeks, or the
            // bound falls below the solver's own at longer expiries.
            const tYears = dte / 365;
            const discSpot = underlyingPrice * Math.exp(-greeksConfig.dividendYield * tYears);
            const discStrike = legCfg.strike * Math.exp(-greeksConfig.riskFreeRate * tYears);
            const lowerBound = Math.max(
              0,
              legCfg.type === "C" ? discSpot - discStrike : discStrike - discSpot,
            );
            const maxGap = Math.max(
              IV_BOUND_MAX_GAP_FLOOR,
              underlyingPrice * IV_BOUND_MAX_GAP_OF_SPOT,
            );
            if (lowerBound - legPrices[j] > maxGap) {
              legGreeksArr.push({ delta: null, gamma: null, theta: null, vega: null, iv: null });
              continue;
            }
            const adjust =
              legPrices[j] > 0 && lowerBound > 0 && legPrices[j] < lowerBound + IV_BOUND_EPSILON;
            const g = computeLegGreeks(
              adjust ? lowerBound + IV_BOUND_EPSILON : legPrices[j],
              underlyingPrice,
              legCfg.strike,
              dte,
              legCfg.type,
              greeksConfig.riskFreeRate,
              greeksConfig.dividendYield,
            );
            if (adjust && g.delta !== null) g.adjusted = "lower_bound";
            legGreeksArr.push(g);

            if (g.delta !== null) {
              allNull = false;
              const weight = (legs[j].quantity * legs[j].multiplier) / 100;
              netDelta += g.delta * weight;
              netGamma += g.gamma! * weight;
              netTheta += g.theta! * weight;
              netVega += g.vega! * weight;
            }
          }

          point.legGreeks = legGreeksArr;
          point.netDelta = allNull ? null : netDelta;
          point.netGamma = allNull ? null : netGamma;
          point.netTheta = allNull ? null : netTheta;
          point.netVega = allNull ? null : netVega;

          // IVP lookup by date
          const ivpDate = ts.split(" ")[0];
          point.ivp = greeksConfig.ivpByDate?.get(ivpDate) ?? null;
        }
      }

      path.push(point);
    }
  }

  return path;
}

// ---------------------------------------------------------------------------
// computeReplayMfeMae
// ---------------------------------------------------------------------------

/**
 * Compute MFE (Maximum Favorable Excursion) and MAE (Maximum Adverse Excursion)
 * from a P&L path.
 *
 * MFE = max of strategyPnl series
 * MAE = min of strategyPnl series
 */
export function computeReplayMfeMae(pnlPath: PnlPoint[]): {
  mfe: number;
  mae: number;
  mfeTimestamp: string;
  maeTimestamp: string;
} {
  if (pnlPath.length === 0) {
    return { mfe: 0, mae: 0, mfeTimestamp: "", maeTimestamp: "" };
  }

  let mfe = pnlPath[0].strategyPnl;
  let mae = pnlPath[0].strategyPnl;
  let mfeTimestamp = pnlPath[0].timestamp;
  let maeTimestamp = pnlPath[0].timestamp;

  for (let i = 1; i < pnlPath.length; i++) {
    const pnl = pnlPath[i].strategyPnl;
    if (pnl > mfe) {
      mfe = pnl;
      mfeTimestamp = pnlPath[i].timestamp;
    }
    if (pnl < mae) {
      mae = pnl;
      maeTimestamp = pnlPath[i].timestamp;
    }
  }

  return { mfe, mae, mfeTimestamp, maeTimestamp };
}
