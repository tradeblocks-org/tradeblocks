/**
 * Enrichment recompute planning shared by the import and enrichment tools.
 *
 * Derived fields in market.enriched depend on earlier sessions (Gap_Pct and
 * Prior_Close on the prior close, Return_20D / SMA50 / RSI on rolling or
 * recursive windows). When bars for an existing session change, every
 * session from that date forward can change, so the recompute window runs
 * from the earliest changed session through the ticker's latest session.
 * The enricher reads OHLCV from `enrichmentLookbackStart(from)` so the first
 * recomputed session still has its full history.
 */
import type { MarketStores } from "../market/stores/index.ts";
import type { BarRow } from "../market/stores/types.ts";
import { MarketDataAuthorityError } from "../market/stores/spot-store.ts";
import { ENRICHMENT_LOOKBACK_CALENDAR_DAYS, enrichmentLookbackStart } from "./market-enricher.ts";

const VIX_FAMILY = new Set(["VIX", "VIX9D", "VIX3M"]);

/** Tickers whose daily bars feed market.enriched_context (SPX sets Trend_Direction). */
const CONTEXT_INPUTS = new Set([...VIX_FAMILY, "SPX"]);

/** Inclusive session window that was recomputed for one ticker. */
export interface RecomputedRange {
  ticker: string;
  from: string;
  to: string;
}

type DailyOhlc = readonly [number, number, number, number];

/** Daily OHLC keyed by date, as the enricher sees it (RTH-aggregated). */
export async function snapshotDailyOhlc(
  stores: MarketStores,
  ticker: string,
  from: string,
  to: string,
): Promise<Map<string, DailyOhlc>> {
  const bars: BarRow[] = await stores.spot.readDailyBars(ticker, from, to);
  const out = new Map<string, DailyOhlc>();
  for (const b of bars) {
    out.set(b.date, [Number(b.open), Number(b.high), Number(b.low), Number(b.close)]);
  }
  return out;
}

function sameOhlc(a: DailyOhlc, b: DailyOhlc): boolean {
  return a.every((v, i) => Math.abs(v - b[i]) <= 1e-9);
}

/**
 * Compare daily OHLC before and after a spot write.
 *
 * - changedDates: sessions that existed before and whose daily OHLC differs.
 * - addedDates:   sessions that had no daily bar before the write.
 * - removedDates: sessions whose daily bar disappeared (e.g. all bars now
 *                 outside RTH); later sessions' prior-row fields change too.
 */
export function diffDailyOhlc(
  before: Map<string, DailyOhlc>,
  after: Map<string, DailyOhlc>,
): { changedDates: string[]; addedDates: string[]; removedDates: string[] } {
  const changedDates: string[] = [];
  const addedDates: string[] = [];
  const removedDates: string[] = [];
  for (const [date, next] of after) {
    const prev = before.get(date);
    if (!prev) addedDates.push(date);
    else if (!sameOhlc(prev, next)) changedDates.push(date);
  }
  for (const date of before.keys()) {
    if (!after.has(date)) removedDates.push(date);
  }
  return {
    changedDates: changedDates.sort(),
    addedDates: addedDates.sort(),
    removedDates: removedDates.sort(),
  };
}

/** Earliest and latest spot session stored for a ticker, or null when none. */
export async function tickerSpotSpan(
  stores: MarketStores,
  ticker: string,
): Promise<{ earliest: string; latest: string } | null> {
  const coverage = await stores.spot.getCoverage(ticker, "0000-01-01", "9999-12-31");
  if (!coverage.earliest || !coverage.latest) return null;
  return { earliest: coverage.earliest, latest: coverage.latest };
}

/**
 * Recompute enrichment for exactly [from, to] (both inclusive, YYYY-MM-DD)
 * and, for the VIX family, the cross-ticker context over the same window.
 * Every session in the window is rewritten regardless of the watermark.
 */
export async function recomputeEnrichmentRange(
  stores: MarketStores,
  ticker: string,
  from: string,
  to: string,
): Promise<{ range: RecomputedRange; lookbackFrom: string; contextComputed: boolean }> {
  await stores.enriched.compute(ticker, from, to);
  let contextComputed = false;
  if (VIX_FAMILY.has(ticker)) {
    await stores.enriched.computeContext(from, to);
    contextComputed = true;
  }
  return {
    range: { ticker, from, to },
    lookbackFrom: enrichmentLookbackStart(from),
    contextComputed,
  };
}

export function isVixFamily(ticker: string): boolean {
  return VIX_FAMILY.has(ticker);
}

/** First and last session whose daily OHLC changed, appeared or disappeared. */
export interface AffectedSessions {
  first: string;
  last: string;
}

/** Changed sessions of one operation, by ticker. */
export type AffectedByTicker = Map<string, AffectedSessions>;

/**
 * Daily OHLC around a write. Dates the store does not read as sessions, such as
 * a file on a market holiday, count as absent instead of failing the write.
 */
export async function snapshotStoredOhlc(
  stores: MarketStores,
  ticker: string,
  from: string,
  to: string,
): Promise<Map<string, DailyOhlc>> {
  try {
    return await snapshotDailyOhlc(stores, ticker, from, to);
  } catch (error) {
    if (error instanceof MarketDataAuthorityError) return new Map();
    throw error;
  }
}

/** Sessions whose daily OHLC differs between two snapshots, or null when none does. */
export function affectedSessions(
  before: Map<string, DailyOhlc>,
  after: Map<string, DailyOhlc>,
): AffectedSessions | null {
  const { changedDates, addedDates, removedDates } = diffDailyOhlc(before, after);
  const dates = [...changedDates, ...addedDates, ...removedDates].sort();
  return dates.length > 0 ? { first: dates[0], last: dates[dates.length - 1] } : null;
}

/**
 * Last calendar date whose enrichment can read a bar from `changed`.
 *
 * A session reads the lookback before the session it follows, so its reach is
 * the lookback plus the longest gap between two sessions (a week is ample).
 */
export function lastDependentDate(changed: string): string {
  const d = new Date(`${changed}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + ENRICHMENT_LOOKBACK_CALENDAR_DAYS + 7);
  return d.toISOString().slice(0, 10);
}

/**
 * Recompute every stored session that reads a changed daily bar, and the
 * cross-ticker context when one of its inputs changed.
 *
 * A change to the ticker's newest session has no dependents and costs nothing,
 * which is every ordinary night.
 */
export async function recomputeDependents(
  stores: MarketStores,
  affected: ReadonlyMap<string, AffectedSessions>,
): Promise<RecomputedRange[]> {
  const ranges: RecomputedRange[] = [];
  let contextFrom: string | null = null;
  let contextTo = "";
  for (const [ticker, { first, last }] of affected) {
    const span = await tickerSpotSpan(stores, ticker);
    if (!span) continue;
    const reach = lastDependentDate(last);
    const to = span.latest < reach ? span.latest : reach;
    if (to <= first) continue;
    await stores.enriched.compute(ticker, first, to);
    ranges.push({ ticker, from: first, to });
    if (CONTEXT_INPUTS.has(ticker)) {
      if (contextFrom === null || first < contextFrom) contextFrom = first;
      if (to > contextTo) contextTo = to;
    }
  }
  if (contextFrom !== null && (await tickerSpotSpan(stores, "VIX"))) {
    await stores.enriched.computeContext(contextFrom, contextTo);
  }
  return ranges;
}
