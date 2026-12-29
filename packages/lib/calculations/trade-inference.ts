/**
 * Trade inference: how sure a strategy's mean net P&L per entry is, and
 * whether it declines over the record.
 *
 * Conventions:
 *   - All log rows with the same open date and time are one entry (one exit
 *     group per side logs one row per side).
 *   - Resampling draws circular blocks of consecutive entry days, so trades
 *     that overlap stay together. Block length = twice the median number of
 *     entry days open at the same time as an entry held for the longest
 *     observed holding period, at least 4.
 *   - A record shorter than 8 blocks has no interval and no trend.
 *   - Identical input and seed give identical results.
 */

/** One row of a trade log, net of fees. */
export interface TradeInferenceTrade {
  /** YYYY-MM-DD */
  openDate: string;
  openTime: string;
  /** YYYY-MM-DD */
  closeDate: string;
  netPl: number;
}

export interface TradeInferenceOptions {
  /** Confidence level of the interval, in (0, 1). Default 0.95. */
  ciLevel?: number;
  /** Number of resamples. Default 10,000. */
  resamples?: number;
  /** Seed of the internal PRNG. Default 42. */
  seed?: number;
}

export type TradeInferenceStatus = "resolved" | "underpowered";

export interface TradeInferenceTrend {
  /** OLS slope of the net P&L per entry against the open date, in $ per year. */
  slopePerYear: number;
  /** Value of the line on the last entry day, in $ per entry. */
  endOfLine: number;
  /**
   * Two-sided p: share of resampled records without a trend whose slope is at
   * least as steep as the observed one (plus-one corrected).
   */
  pValue: number;
}

export interface TradeInferenceResult {
  entries: number;
  entryDays: number;
  /** Distinct days on which P&L was realized. */
  closingDays: number;
  firstEntry: string;
  lastEntry: string;
  netPl: number;
  /** Mean net P&L per entry, in $. */
  meanPerEntry: number;
  /** Percentile interval of meanPerEntry; null bounds when underpowered. */
  ci: { level: number; low: number | null; high: number | null };
  /** Null when underpowered. */
  trend: TradeInferenceTrend | null;
  status: TradeInferenceStatus;
  /** Entry days per block. */
  blockEntryDays: number;
  /** Fewest entry days for an interval and a trend: 8 blocks. */
  minEntryDays: number;
  resamples: number;
  seed: number;
}

const MIN_BLOCKS = 8;
const MIN_BLOCK_ENTRY_DAYS = 4;
const DAY_MS = 86_400_000;

interface EntryDay {
  day: number;
  lastClose: number;
  pl: number;
  entries: number;
}

function dayNumber(date: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms)) throw new RangeError(`${date} is not a calendar date (YYYY-MM-DD)`);
  return ms / DAY_MS;
}

function groupByEntryDay(trades: TradeInferenceTrade[]): EntryDay[] {
  const days = new Map<string, EntryDay & { times: Set<string> }>();
  for (const t of trades) {
    if (!Number.isFinite(t.netPl)) {
      throw new TypeError(`net P&L of the trade opened ${t.openDate} must be a finite number`);
    }
    const lastClose = dayNumber(t.closeDate);
    let row = days.get(t.openDate);
    if (!row) {
      row = { day: dayNumber(t.openDate), lastClose, pl: 0, entries: 0, times: new Set() };
      days.set(t.openDate, row);
    }
    row.lastClose = Math.max(row.lastClose, lastClose);
    row.pl += t.netPl;
    row.times.add(t.openTime);
    row.entries = row.times.size;
  }
  return [...days.values()].sort((a, b) => a.day - b.day);
}

function blockLength(days: EntryDay[]): number {
  const hold = Math.max(...days.map((d) => d.lastClose - d.day));
  const overlap: number[] = [];
  let end = 0;
  for (let i = 0; i < days.length; i++) {
    while (end < days.length && days[end].day <= days[i].day + hold) end++;
    overlap.push(end - i);
  }
  overlap.sort((a, b) => a - b);
  const mid = Math.floor(overlap.length / 2);
  const median = overlap.length % 2 ? overlap[mid] : (overlap[mid - 1] + overlap[mid]) / 2;
  return Math.max(MIN_BLOCK_ENTRY_DAYS, 2 * Math.floor(median));
}

/** mulberry32, as in paired-block-bootstrap.ts. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return function () {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `statistic` of each resampled record, given as indices into the entry days. */
function resample(
  n: number,
  block: number,
  resamples: number,
  seed: number,
  statistic: (index: Int32Array) => number,
): Float64Array {
  const rng = mulberry32(seed);
  const index = new Int32Array(n);
  const out = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < n; i += block) {
      const start = Math.floor(rng() * n);
      for (let k = 0; k < block && i + k < n; k++) index[i + k] = (start + k) % n;
    }
    out[r] = statistic(index);
  }
  return out;
}

function percentileOf(sorted: Float64Array, p: number): number {
  const rank = p * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo] + (rank - lo) * (sorted[hi] - sorted[lo]);
}

function trendOf(
  days: EntryDay[],
  mean: number,
  block: number,
  resamples: number,
  seed: number,
): TradeInferenceTrend {
  const years = days.map((d) => d.day / 365.25);
  // Weighted OLS: each entry day carries its number of entries.
  const slope = (pl: (i: number) => number, entries: (i: number) => number): number => {
    let count = 0;
    let sumX = 0;
    let sumPl = 0;
    for (let i = 0; i < years.length; i++) {
      count += entries(i);
      sumX += entries(i) * years[i];
      sumPl += pl(i);
    }
    const meanX = sumX / count;
    const meanPl = sumPl / count;
    let sxy = 0;
    let sxx = 0;
    for (let i = 0; i < years.length; i++) {
      const dx = years[i] - meanX;
      sxy += dx * (pl(i) - entries(i) * meanPl);
      sxx += entries(i) * dx * dx;
    }
    return sxy / sxx;
  };
  const observed = slope(
    (i) => days[i].pl,
    (i) => days[i].entries,
  );
  // The dates stay, blocks of results move: a record with the same results and no trend.
  const centered = days.map((d) => d.pl - d.entries * mean);
  const drawn = resample(days.length, block, resamples, seed, (index) =>
    slope(
      (i) => centered[index[i]],
      (i) => days[index[i]].entries,
    ),
  );
  let steeper = 0;
  for (const s of drawn) if (Math.abs(s) >= Math.abs(observed)) steeper++;
  const entries = days.reduce((s, d) => s + d.entries, 0);
  const meanYear = days.reduce((s, d, i) => s + d.entries * years[i], 0) / entries;
  return {
    slopePerYear: observed,
    endOfLine: mean + observed * (years[years.length - 1] - meanYear),
    pValue: (1 + steeper) / (1 + resamples),
  };
}

/** Mean net P&L per entry with its interval, and its trend over the record. */
export function tradeInference(
  trades: TradeInferenceTrade[],
  options: TradeInferenceOptions = {},
): TradeInferenceResult {
  const { ciLevel = 0.95, resamples = 10_000, seed = 42 } = options;
  if (trades.length === 0) throw new Error("trade inference needs at least one trade");
  if (!(ciLevel > 0 && ciLevel < 1)) throw new Error(`ciLevel must be in (0, 1), got ${ciLevel}`);
  if (!Number.isInteger(resamples) || resamples < 1) {
    throw new Error(`resamples must be a positive integer, got ${resamples}`);
  }
  const days = groupByEntryDay(trades);
  const n = days.length;
  const block = blockLength(days);
  const minEntryDays = MIN_BLOCKS * block;
  const netPl = days.reduce((s, d) => s + d.pl, 0);
  const entries = days.reduce((s, d) => s + d.entries, 0);
  const mean = netPl / entries;
  const resolved = n >= minEntryDays;
  let low: number | null = null;
  let high: number | null = null;
  if (resolved) {
    const means = resample(n, block, resamples, seed, (index) => {
      let pl = 0;
      let count = 0;
      for (const i of index) {
        pl += days[i].pl;
        count += days[i].entries;
      }
      return pl / count;
    }).sort();
    low = percentileOf(means, (1 - ciLevel) / 2);
    high = percentileOf(means, (1 + ciLevel) / 2);
  }
  const openDates = trades.map((t) => t.openDate).sort();
  return {
    entries,
    entryDays: n,
    closingDays: new Set(trades.map((t) => t.closeDate)).size,
    firstEntry: openDates[0],
    lastEntry: openDates[openDates.length - 1],
    netPl,
    meanPerEntry: mean,
    ci: { level: ciLevel, low, high },
    // A seed of its own, so the two resamplings are not the same draws.
    trend: resolved ? trendOf(days, mean, block, resamples, seed + 1) : null,
    status: resolved ? "resolved" : "underpowered",
    blockEntryDays: block,
    minEntryDays,
    resamples,
    seed,
  };
}
