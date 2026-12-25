/**
 * Trade Replay Tools
 *
 * MCP tool for replaying trades using historical minute-level option bars
 * read from the local market-data cache. Supports two modes:
 *   A) Hypothetical replay — explicit legs with strikes/expiry/dates
 *   B) Tradelog replay — block_id + trade_index to replay from existing trade data
 *
 * Tools registered:
 *   - replay_trade — Replay a trade and compute minute-by-minute P&L path with MFE/MAE
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getConnection } from "../db/connection.ts";
import { createToolOutput } from "../utils/output-formatter.ts";
import type { MarketStores } from "../market/stores/index.ts";
import { extractRoot } from "../market/tickers/resolver.ts";
import type { QuoteRow } from "../market/stores/types.ts";
import {
  parseLegsString,
  buildOccTicker,
  computeStrategyPnlPath,
  computeReplayMfeMae,
  markPrice,
  chooseLegQuotes,
  ooLegOccTicker,
  spxPmSeries,
  quoteMinuteTiming,
  unknownQuotesAreMinuteStart,
  UNKNOWN_QUOTE_TIMING_ENV,
  NO_BID_MAX_PRIOR_MID,
  type QuoteMinuteTiming,
  type ReplayLeg,
  type ReplayResult,
  type GreeksConfig,
} from "../utils/trade-replay.ts";
import type { BarRow } from "../utils/market-provider.ts";
import {
  EARLY_CLOSE_TIME,
  closedEarly,
  earlyCloseNote,
  quotesUntilClose,
} from "../utils/early-close.ts";
import { tradeClock } from "./shared/exit-input-gate.ts";
import { getSofrRateByKey } from "@tradeblocks/lib";

/** Risk-free rate (decimal) for option repricing on `date` (YYYY-MM-DD): bundled SOFR. */
export function replayRiskFreeRate(date: string): number {
  return getSofrRateByKey(date) / 100;
}

// ---------------------------------------------------------------------------
// Zod schema
// ---------------------------------------------------------------------------

export const replayTradeSchema = z.object({
  // Mode A: Hypothetical / explicit legs
  legs: z
    .array(
      z.object({
        ticker: z.string().describe("Underlying ticker, e.g., 'SPY', 'SPX'"),
        strike: z.number().describe("Strike price"),
        type: z.enum(["C", "P"]).describe("Call or Put"),
        expiry: z.string().describe("Expiration date YYYY-MM-DD"),
        quantity: z.number().describe("Positive = long, negative = short"),
        entry_price: z.number().describe("Per-contract entry price (premium paid/received)"),
      }),
    )
    .optional()
    .describe("Explicit leg definitions for hypothetical replay"),

  // Mode B: Tradelog replay
  block_id: z.string().optional().describe("Block ID to load trade from"),
  trade_index: z
    .number()
    .optional()
    .describe("0-based index of trade in block's tradelog (ordered by date_opened)"),

  // Common fields
  open_date: z
    .string()
    .optional()
    .describe(
      "Trade open date YYYY-MM-DD (required for hypothetical mode, auto-resolved for tradelog mode)",
    ),
  close_date: z
    .string()
    .optional()
    .describe(
      "Trade close date YYYY-MM-DD (required for hypothetical, auto-resolved for tradelog)",
    ),
  open_time: tradeClock
    .optional()
    .describe(
      "Trade entry time HH:MM ET. The P&L path starts at the first bar at or after this time " +
        "on open_date. Optional for hypothetical mode (defaults to the first available bar); " +
        "auto-resolved from the tradelog's time_opened in tradelog mode.",
    ),
  close_time: tradeClock
    .optional()
    .describe(
      "Trade close time HH:MM ET. When close_at is 'trade' (default), the P&L path ends at the " +
        "last bar at or before this time on close_date. Optional for hypothetical mode (defaults " +
        "to the last available bar); auto-resolved from the tradelog's time_closed in tradelog mode.",
    ),
  multiplier: z
    .number()
    .default(100)
    .describe("Contract multiplier (default 100 for standard options)"),
  format: z
    .enum(["full", "summary", "sampled"])
    .default("sampled")
    .describe(
      "Output format: 'sampled' returns path sampled at ~15min intervals (default), " +
        "'full' returns complete minute-by-minute P&L path, " +
        "'summary' returns MFE/MAE/P&L without minute-level path",
    ),
  close_at: z
    .enum(["trade", "expiry"])
    .default("trade")
    .describe(
      "When to end the P&L path: 'trade' (default) truncates at the trade's close time " +
        "(tradelog time_closed, or close_time in hypothetical mode), " +
        "'expiry' shows the full path through close_date / option expiry.",
    ),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** OO leg month abbreviation (lower-cased) → two-digit month. */
const MONTH_MAP: Record<string, string> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

/**
 * Convert OO expiry hint "Mar 13" + year "2026" → "2026-03-13".
 *
 * The hint carries no year. A leg cannot expire before the trade opens, so a
 * date that resolves before `tradeOpenDate` belongs to the next year (a
 * December entry with a January leg). A same-day expiry stays in `year`.
 *
 * The month matches case-insensitively ("Mar", "MAR"); any other word is
 * refused rather than guessed.
 */
function resolveOOExpiryHint(hint: string, year: string, tradeOpenDate: string): string {
  const [mon, day] = hint.split(" ");
  const key = mon.toLowerCase();
  const mm = Object.hasOwn(MONTH_MAP, key) ? MONTH_MAP[key] : undefined;
  if (mm === undefined) {
    throw new Error(
      `Unknown month "${mon}" in OO leg expiry "${hint}" — expected a three-letter month such as "Mar"`,
    );
  }
  const dd = day.padStart(2, "0");
  const resolved = `${year}-${mm}-${dd}`;
  if (resolved < tradeOpenDate.slice(0, 10)) {
    return `${Number(year) + 1}-${mm}-${dd}`;
  }
  return resolved;
}

/**
 * Derive fetch date range from OO leg expiryHints.
 *
 * For calendar spreads (different expiries): min(expiry)→max(expiry).
 * For single-expiry trades: tradeOpenDate→expiry.
 * Returns null if no legs have expiryHint (caller falls back to trade dates).
 */
export function resolveOODateRange(
  parsedLegs: import("../utils/trade-replay.ts").ParsedLegOO[],
  tradeYear: string,
  tradeOpenDate: string,
): { from: string; to: string } | null {
  const hints = parsedLegs
    .filter((l) => l.expiryHint)
    .map((l) => resolveOOExpiryHint(l.expiryHint!, tradeYear, tradeOpenDate));

  if (hints.length === 0) return null;

  const sorted = [...hints].sort();
  const maxDate = sorted[sorted.length - 1];

  // Always start from trade open date — bars are needed from entry, not from expiry.
  // End at the latest expiry to cover the full path.
  return { from: tradeOpenDate, to: maxDate };
}

// ---------------------------------------------------------------------------
// Handler (exported for testing)
// ---------------------------------------------------------------------------

export async function handleReplayTrade(
  params: z.infer<typeof replayTradeSchema>,
  baseDir: string,
  stores: MarketStores,
  injectedConn?: import("@duckdb/node-api").DuckDBConnection,
): Promise<ReplayResult> {
  const { legs: inputLegs, block_id, trade_index, multiplier, close_at = "trade" } = params;
  let { open_date, close_date } = params;
  if (inputLegs?.length && (block_id !== undefined || trade_index !== undefined)) {
    throw new Error("Give either legs or block_id + trade_index, not both");
  }
  if (!inputLegs?.length && (params.open_time || params.close_time)) {
    throw new Error(
      "open_time and close_time apply to explicit legs only; a trade from a block uses the times " +
        "in its trade log",
    );
  }
  let tradeOpenTimestamp: string | undefined; // "YYYY-MM-DD HH:MM" when the trade was entered
  let tradeCloseTimestamp: string | undefined; // "YYYY-MM-DD HH:MM" when trade actually closed

  let replayLegs: ReplayLeg[];

  if (inputLegs && inputLegs.length > 0) {
    // ----- Mode A: Hypothetical replay -----
    if (!open_date || !close_date) {
      throw new Error("open_date and close_date are required for hypothetical replay mode");
    }

    // Stores read through the shared handle, which is closed when idle (#445).
    // The tool lease only keeps an open handle open, so open it here the same
    // way tradelog mode does below.
    if (!injectedConn) await getConnection(baseDir);

    replayLegs = inputLegs.map((leg) => ({
      occTicker: buildOccTicker(leg.ticker, leg.expiry, leg.type, leg.strike),
      quantity: leg.quantity,
      entryPrice: leg.entry_price,
      multiplier,
    }));

    if (params.open_time) {
      tradeOpenTimestamp = `${open_date} ${params.open_time.slice(0, 5)}`;
    }
    if (params.close_time) {
      tradeCloseTimestamp = `${close_date} ${params.close_time.slice(0, 5)}`;
    }
  } else if (block_id !== undefined && trade_index !== undefined) {
    // ----- Mode B: Tradelog replay -----
    const conn = injectedConn ?? (await getConnection(baseDir));

    const result = await conn.runAndReadAll(
      `SELECT legs, premium, date_opened, date_closed, ticker, num_contracts, time_closed, time_opened
       FROM trades.trade_data
       WHERE block_id = '${block_id.replace(/'/g, "''")}'
       ORDER BY date_opened, rowid
       LIMIT 1 OFFSET ${trade_index}`,
    );

    const rows = result.getRows();
    if (rows.length === 0) {
      throw new Error(`No trade found at index ${trade_index} in block "${block_id}"`);
    }

    const row = rows[0];
    const legsStr = String(row[0] ?? "");
    const premium = Number(row[1] ?? 0);
    const dateOpened = String(row[2] ?? "");
    const dateClosed = String(row[3] ?? "");
    const ticker = String(row[4] ?? "");
    const numContracts = Number(row[5] ?? 1);
    const timeClosed = String(row[6] ?? "");
    const timeOpened = String(row[7] ?? "");

    // Build actual trade open/close timestamps for path truncation.
    // time_opened / time_closed are "HH:MM:SS" or "HH:MM" — normalize to "HH:MM".
    if (dateOpened && timeOpened) {
      tradeOpenTimestamp = `${dateOpened} ${timeOpened.slice(0, 5)}`;
    }
    if (dateClosed && timeClosed) {
      tradeCloseTimestamp = `${dateClosed} ${timeClosed.slice(0, 5)}`;
    }

    // Use trade dates if not provided
    open_date = open_date || dateOpened;
    close_date = close_date || dateClosed;

    // Parse legs from tradelog
    let parsedLegs;
    try {
      parsedLegs = parseLegsString(legsStr);
    } catch {
      throw new Error(
        `Cannot parse legs "${legsStr}" from tradelog — use hypothetical mode with explicit strikes`,
      );
    }

    // Build ReplayLeg[] from parsed legs
    const root = ticker || parsedLegs[0].root;
    const perContractPremium = numContracts > 0 ? premium / numContracts : premium;

    // OO format provides per-leg entry price, contract count, and expiry hint
    const hasOOData = parsedLegs.some((l) => l.entryPrice !== undefined);

    // Resolve per-leg expiry: OO expiryHint ("Mar 13") + year from trade date,
    // rolled to the next year when it would precede the open date
    const tradeOpenDate = open_date || dateOpened;
    const tradeYear = tradeOpenDate.split("-")[0];

    // Override fetch date range from OO expiryHints when available
    if (hasOOData) {
      const ooRange = resolveOODateRange(parsedLegs, tradeYear, tradeOpenDate);
      if (ooRange) {
        open_date = ooRange.from;
        close_date = ooRange.to;
      }
    }

    replayLegs = parsedLegs.map((leg) => {
      let legExpiry = close_date!;
      if (hasOOData && leg.expiryHint) {
        legExpiry = resolveOOExpiryHint(leg.expiryHint, tradeYear, tradeOpenDate);
      }
      return {
        // OO fills SPX legs from SPXW, the monthly expiration included.
        occTicker: hasOOData
          ? ooLegOccTicker(root, legExpiry, leg.type, leg.strike)
          : buildOccTicker(root, legExpiry, leg.type, leg.strike),
        quantity: hasOOData
          ? leg.quantity * (leg.contracts ?? 1)
          : leg.quantity * (numContracts > 0 ? numContracts : 1),
        entryPrice: hasOOData ? leg.entryPrice! : perContractPremium / parsedLegs.length,
        multiplier,
      };
    });
  } else {
    throw new Error(
      "Provide either legs[] for hypothetical mode or block_id + trade_index for tradelog mode",
    );
  }

  // ----- Read minute quotes for each option leg via QuoteStore -----
  // Mark = (bid+ask)/2 as open/high/low/close (mid-price is the canonical
  // mark for option-leg pricing).
  //
  // The store resolves the partition by underlying but matches OCC tickers
  // exactly, so an SPX-root ticker never reads SPXW-ingested quotes on its
  // own. Tradelogs carry the root "SPX" for SPXW trades, so for each SPX-root
  // leg on a PM-series expiration the SPXW ticker is read alongside it and
  // chooseLegQuotes decides which contract the leg replays. An Option Omega
  // leg on a monthly expiration already names SPXW (ooLegOccTicker).
  //
  // Group OCC tickers by underlying before each readQuotes call: the store
  // enforces a single-underlying invariant per call.

  const byUnderlying = new Map<string, Set<string>>();
  const addRead = (occTicker: string) => {
    const underlying = stores.quote.tickers.resolve(extractRoot(occTicker));
    const set = byUnderlying.get(underlying) ?? new Set<string>();
    set.add(occTicker);
    byUnderlying.set(underlying, set);
  };
  for (const leg of replayLegs) {
    addRead(leg.occTicker);
    const pm = spxPmSeries(leg.occTicker);
    if (pm.kind === "pm-series") addRead(pm.occTicker);
  }

  const quotesByOcc = new Map<string, QuoteRow[]>();
  for (const [underlying, occs] of byUnderlying) {
    let result: Map<string, QuoteRow[]>;
    try {
      // The replay solves its own greeks from bid and ask. One stored greek is
      // read only because it brings the provenance columns quoteMinuteTiming needs.
      result = await stores.quote.readQuotes([...occs], open_date!, close_date!, ["iv"]);
    } catch (error) {
      throw new Error(
        `Replay unavailable: reading ${underlying} option quotes for ${[...occs].join(", ")} ` +
          `failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    for (const [occ, rows] of result) quotesByOcc.set(occ, quotesUntilClose(rows));
  }

  // A leg without usable quotes empties the whole path (computeStrategyPnlPath
  // needs a mark for every leg), which used to come back as a zero MFE/MAE/P&L
  // that looked like a result. The replay refuses and names the legs instead.
  // Quote sanity (usableLegQuotes): opening-rotation rows (before 09:32 ET) and
  // rows with a non-positive bid or ask are dropped, except a no-bid row on a
  // near-worthless leg; computeStrategyPnlPath forward-fills the previous mark
  // across the gap.
  const unavailable: string[] = [];
  const notes: string[] = [];
  const timingsByDate = new Map<string, Set<QuoteMinuteTiming>>();
  const unknownIsStart = unknownQuotesAreMinuteStart();
  const declaredStartDates = new Set<string>();
  const barsByLeg: BarRow[][] = [];
  replayLegs = replayLegs.map((leg, i) => {
    const choice = chooseLegQuotes(leg.occTicker, quotesByOcc);
    if ("unavailable" in choice) {
      unavailable.push(`leg ${i + 1} ${choice.unavailable}`);
      barsByLeg.push([]);
      return leg;
    }
    if (choice.rejectedNoBidRows) {
      notes.push(
        `Leg ${i + 1} ${choice.occTicker}: ${choice.rejectedNoBidRows} no-bid quote(s) not used ` +
          `because the leg's last two-sided price was above ${NO_BID_MAX_PRIOR_MID}; that ` +
          "price is carried forward and may be stale.",
      );
    }
    const quotesByDate = new Map<string, QuoteRow[]>();
    for (const q of quotesByOcc.get(choice.occTicker) ?? []) {
      const date = q.timestamp.slice(0, 10);
      const rows = quotesByDate.get(date);
      if (rows) rows.push(q);
      else quotesByDate.set(date, [q]);
    }
    for (const [date, rows] of quotesByDate) {
      const timings = timingsByDate.get(date) ?? new Set<QuoteMinuteTiming>();
      let timing = quoteMinuteTiming(rows);
      if (timing === "unknown" && unknownIsStart) {
        timing = "start";
        declaredStartDates.add(date);
      }
      timings.add(timing);
      timingsByDate.set(date, timings);
    }
    barsByLeg.push(
      choice.quotes.map((q) => {
        const [date, time] = q.timestamp.split(" ");
        const mid = (q.bid + q.ask) / 2;
        return {
          ticker: q.occ_ticker,
          date,
          time,
          open: mid,
          high: mid,
          low: mid,
          close: mid,
          bid: q.bid,
          ask: q.ask,
          volume: 0,
        };
      }),
    );
    return choice.occTicker === leg.occTicker ? leg : { ...leg, occTicker: choice.occTicker };
  });
  if (unavailable.length > 0) {
    throw new Error(
      `Replay unavailable: no usable option quotes for ${unavailable.length} of ` +
        `${replayLegs.length} legs between ${open_date} and ${close_date} — ` +
        `${unavailable.join("; ")}. Backfill the quotes with the data-pipeline tools.`,
    );
  }

  // ----- Fetch underlying bars + build greeks config -----
  // Reverse-map weekly roots back to standard root for underlying fetch
  const REVERSE_ROOT_MAP: Record<string, string> = {
    SPXW: "SPX",
    NDXP: "NDX",
    RUTW: "RUT",
  };
  const DIVIDEND_YIELDS: Record<string, number> = {
    SPX: 0.015,
    SPXW: 0.015,
    NDX: 0.015,
    NDXP: 0.015,
  };

  // Extract root from first leg's OCC ticker
  const firstRootMatch = replayLegs[0]?.occTicker.match(/^([A-Z]+)/);
  const rawRoot = firstRootMatch ? firstRootMatch[1] : "";
  const underlyingTicker = REVERSE_ROOT_MAP[rawRoot] ?? rawRoot;
  const dividendYield = DIVIDEND_YIELDS[rawRoot] ?? 0;

  // Read underlying minute bars via SpotStore, falling back to the daily
  // aggregate (readDailyBars) when minute bars are absent. The daily
  // fallback keeps greeks computable on dates with sparse intraday
  // coverage.
  let underlyingBars: BarRow[] = await stores.spot.readBars(
    underlyingTicker,
    open_date!,
    close_date!,
  );
  let underlyingFromDaily = false;
  if (underlyingBars.length === 0) {
    try {
      underlyingBars = await stores.spot.readDailyBars(underlyingTicker, open_date!, close_date!);
      underlyingFromDaily = true;
    } catch {
      // No fallback available — greeks will be omitted
    }
  }
  // Defense-in-depth: drop any underlying bar with a zero/null OHLC value.
  // SPX/QQQ/etc. always have a real price — a zero in spot is a provider
  // gap (see ParquetSpotStore writer guard), and feeding it into Black-
  // Scholes greeks computation produces nonsense (S=0 → infinite delta etc.).
  // Raw bars are left unfiltered upstream so option tickers can keep
  // legitimate "no trade" zero rows; the filtering responsibility lives
  // here at the underlying-consumer site.
  if (underlyingBars.length > 0) {
    underlyingBars = underlyingBars.filter(
      (b) =>
        Number.isFinite(b.open) &&
        b.open > 0 &&
        Number.isFinite(b.high) &&
        b.high > 0 &&
        Number.isFinite(b.low) &&
        b.low > 0 &&
        Number.isFinite(b.close) &&
        b.close > 0,
    );
  }

  // Build underlying price map for greeks config
  const underlyingPrices = new Map<string, number>();
  // Quotes taken at the start of the minute match the minute bar's open, not its
  // (high + low) / 2 (about 30 s later). In fast markets the later spot puts an
  // in-the-money leg's mid below intrinsic, its IV cannot be solved and the
  // decomposition books the leg's whole move as residual. The open is about 60 s
  // too early for end-of-minute quotes, so it is used only on dates where every
  // leg's quotes are known to be start-of-minute. Other dates, and daily bars,
  // keep the bar's mark.
  const spotBases = new Set<"minute_open" | "bar_mark">();
  const unknownTimingDates = new Set<string>();
  for (const b of underlyingBars) {
    const ts = `${b.date} ${b.time ?? ""}`.trim();
    const timings = timingsByDate.get(b.date);
    const useOpen =
      !underlyingFromDaily && b.time != null && timings?.size === 1 && timings.has("start");
    underlyingPrices.set(ts, useOpen ? b.open : markPrice(b));
    if (timings) {
      spotBases.add(useOpen ? "minute_open" : "bar_mark");
      if (!useOpen && timings.has("unknown")) unknownTimingDates.add(b.date);
    }
  }
  const spotBasis: ReplayResult["spotBasis"] =
    underlyingFromDaily || spotBases.size === 0
      ? underlyingFromDaily
        ? "daily_bar"
        : "bar_mark"
      : spotBases.size === 2
        ? "mixed"
        : [...spotBases][0];
  if (!underlyingFromDaily && unknownTimingDates.size > 0) {
    notes.push(
      `Greeks on ${unknownTimingDates.size} date(s) use the underlying minute bar's mark, not its ` +
        "open: the stored quotes do not say whether they were taken at the start or the end of " +
        "the minute, so spot and quote can be up to about 30 seconds apart.",
    );
  }
  if (!underlyingFromDaily && declaredStartDates.size > 0) {
    notes.push(
      `Quotes on ${declaredStartDates.size} date(s) do not say when in the minute they were taken; ` +
        `they count as start-of-minute because ${UNKNOWN_QUOTE_TIMING_ENV} is set.`,
    );
  }

  // Build sorted timestamps for tolerant nearest-timestamp lookup: when a
  // leg's quote timestamp doesn't have an exact underlying-price match
  // (e.g. one source skipped a minute), greeks computation falls back to
  // the nearest underlying timestamp within tolerance.
  const sortedTimestamps = Array.from(underlyingPrices.keys())
    .filter((k) => k.includes(" ")) // Only intraday timestamps, not date-only keys
    .sort();

  // VIX IVP lookup via EnrichedStore.read — used as an optional input to
  // the greeks model when implied-vol percentile context is available.
  let ivpByDate: Map<string, number> | undefined;
  try {
    const vixEnriched = await stores.enriched.read({
      ticker: "VIX",
      from: open_date!,
      to: close_date!,
      includeContext: false,
    });
    const map = new Map<string, number>();
    for (const row of vixEnriched) {
      const ivp = row.ivp;
      if (ivp != null) {
        map.set(String(row.date), Number(ivp));
      }
    }
    if (map.size > 0) {
      ivpByDate = map;
    }
  } catch {
    // IVP is optional enrichment — don't fail
  }

  // Build GreeksConfig
  let greeksConfig: GreeksConfig | undefined;
  if (underlyingPrices.size > 0) {
    greeksConfig = {
      underlyingPrices,
      sortedTimestamps,
      legs: replayLegs.map((leg) => {
        // Extract strike, type, expiry from OCC ticker: ROOT{YYMMDD}{C|P}{strike*1000}
        const occMatch = leg.occTicker.match(/^[A-Z]+(\d{6})([CP])(\d{8})$/);
        if (!occMatch) return { strike: 0, type: "C" as const, expiryDate: "" };
        const yymmdd = occMatch[1];
        const type = occMatch[2] as "C" | "P";
        const strike = parseInt(occMatch[3], 10) / 1000;
        const expiryDate = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
        return { strike, type, expiryDate };
      }),
      riskFreeRate: replayRiskFreeRate(open_date!),
      dividendYield,
      ivpByDate,
    };
  }

  // An entry or exit after an early close has no price of its own; the note names it.
  const afterClose = (timestamp: string | undefined, date: string) => {
    const time = timestamp?.slice(11, 16);
    return time && timestamp!.startsWith(date) && time > EARLY_CLOSE_TIME ? time : undefined;
  };

  // ----- Compute P&L path + MFE/MAE -----
  let fullPath = computeStrategyPnlPath(replayLegs, barsByLeg, greeksConfig);

  // The path starts at entry: bars before the trade was opened are priced
  // against fills that did not exist yet, so pre-entry drift would be
  // attributed to the trade. Forward-fill inside computeStrategyPnlPath has
  // already run over the full range, so the first retained bar carries the
  // latest mark for every leg.
  if (tradeOpenTimestamp) {
    const openDay = tradeOpenTimestamp.slice(0, 10);
    fullPath = fullPath.filter((p) => p.timestamp >= tradeOpenTimestamp!);
    if (fullPath.length === 0) {
      throw new Error(
        `Replay unavailable: no usable option quotes at or after entry ${tradeOpenTimestamp} ` +
          `for ${replayLegs.map((leg) => leg.occTicker).join(", ")} through ${close_date}. ` +
          (afterClose(tradeOpenTimestamp, openDay) && closedEarly(openDay)
            ? earlyCloseNote(openDay, { entry: afterClose(tradeOpenTimestamp, openDay) })
            : `Backfill the quotes with the data-pipeline tools.`),
      );
    }
  }

  let { mfe, mae, mfeTimestamp, maeTimestamp } = computeReplayMfeMae(fullPath);
  let totalPnl = fullPath[fullPath.length - 1].strategyPnl;

  // Surface a warning when >50% of leg-timestamps have null greeks — the
  // most common cause is sparse IV data or 0DTE legs falling outside the
  // pricing model's valid range.
  let greeksNullCount = 0;
  let greeksTotalCount = 0;
  for (const point of fullPath) {
    if (point.legGreeks) {
      for (const lg of point.legGreeks) {
        greeksTotalCount++;
        if (lg.delta === null) greeksNullCount++;
      }
    }
  }
  const greeksWarning =
    greeksTotalCount > 0 && greeksNullCount / greeksTotalCount > 0.5
      ? `Greeks unavailable for ${greeksNullCount} of ${greeksTotalCount} leg-timestamps (0DTE options use Bachelier model; some legs may have insufficient time value for IV computation)`
      : null;

  // Apply format filter
  // Truncate path at trade close timestamp when close_at === "trade" (default)
  // This ensures decompose_greeks and exit triggers only analyze the actual holding period
  if (close_at === "trade" && tradeCloseTimestamp && fullPath.length > 0) {
    const truncIdx = fullPath.findIndex((p) => p.timestamp > tradeCloseTimestamp!);
    if (truncIdx === 0) {
      throw new Error(
        `Replay unavailable: no usable option quotes at or before close ${tradeCloseTimestamp}` +
          (tradeOpenTimestamp ? ` (at or after entry ${tradeOpenTimestamp})` : "") +
          ` for ${replayLegs.map((leg) => leg.occTicker).join(", ")}.`,
      );
    }
    if (truncIdx > 0) {
      fullPath = fullPath.slice(0, truncIdx);
      // Recompute MFE/MAE/totalPnl on truncated path
      mfe = -Infinity;
      mae = Infinity;
      for (const p of fullPath) {
        if (p.strategyPnl > mfe) {
          mfe = p.strategyPnl;
          mfeTimestamp = p.timestamp;
        }
        if (p.strategyPnl < mae) {
          mae = p.strategyPnl;
          maeTimestamp = p.timestamp;
        }
      }
      totalPnl = fullPath[fullPath.length - 1].strategyPnl;
    }
  }

  // Early closes the trade was held on. The entry day counts even when the path
  // starts later because the entry itself was after that day's close.
  const heldDays = new Set(fullPath.map((point) => point.timestamp.slice(0, 10)));
  if (tradeOpenTimestamp) heldDays.add(tradeOpenTimestamp.slice(0, 10));
  const earlyCloses = [...heldDays].filter(closedEarly).sort();
  for (const date of earlyCloses) {
    notes.push(
      earlyCloseNote(date, {
        entry: afterClose(tradeOpenTimestamp, date),
        exit: close_at === "trade" ? afterClose(tradeCloseTimestamp, date) : undefined,
      }),
    );
  }

  const { format } = params;
  let pnlPath: typeof fullPath;
  if (format === "summary") {
    // Return only MFE, MAE, and boundary points (first, last, MFE timestamp, MAE timestamp)
    const keyTimestamps = new Set([
      fullPath[0]?.timestamp,
      fullPath[fullPath.length - 1]?.timestamp,
      mfeTimestamp,
      maeTimestamp,
    ]);
    pnlPath = fullPath.filter((p) => keyTimestamps.has(p.timestamp));
  } else if (format === "sampled") {
    // Sample at ~15min intervals (keep every 15th bar, plus first/last/MFE/MAE)
    const keyTimestamps = new Set([mfeTimestamp, maeTimestamp]);
    pnlPath = fullPath.filter(
      (p, i) =>
        i === 0 || i === fullPath.length - 1 || i % 15 === 0 || keyTimestamps.has(p.timestamp),
    );
  } else {
    pnlPath = fullPath;
  }

  // Counted on the whole analyzed path, not on the points the format keeps.
  let adjustedLegPoints = 0;
  for (const point of fullPath) {
    for (const g of point.legGreeks ?? []) if (g.adjusted) adjustedLegPoints++;
  }
  if (adjustedLegPoints > 0) {
    notes.push(
      `${adjustedLegPoints} leg-minute(s) were quoted slightly below the option's lower bound; ` +
        "their IV was solved at the bound, so those greeks (legGreeks[].adjusted) are estimates.",
    );
  }

  return {
    pnlPath,
    mfe,
    mae,
    mfeTimestamp,
    maeTimestamp,
    totalPnl,
    totalBars: fullPath.length,
    legs: replayLegs,
    greeksWarning,
    ...(greeksConfig ? { riskFreeRate: greeksConfig.riskFreeRate, spotBasis } : {}),
    ...(adjustedLegPoints > 0 ? { adjustedLegPoints } : {}),
    ...(earlyCloses.length > 0 ? { earlyCloses } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerReplayTools(
  server: McpServer,
  baseDir: string,
  stores: MarketStores,
): void {
  server.registerTool(
    "replay_trade",
    {
      description:
        "Replay a trade using historical minute-level option bars. " +
        "Reads option-leg quotes via QuoteStore and underlying bars via SpotStore (cache only); " +
        "a leg with no usable cached quotes returns an error naming the leg, never a zero-valued replay. " +
        "SPX-root legs on weekly/daily (PM-settled) expirations replay the listed SPXW contract. " +
        "On the AM-settled monthly expiration, Option Omega tradelog legs replay SPXW (the contract Option Omega fills); " +
        "explicit SPX legs and other tradelogs replay the SPX monthly, which is never substituted. " +
        "Use the data-pipeline tools to backfill cache. " +
        "Returns minute-by-minute P&L path with MFE (Maximum Favorable Excursion) and MAE (Maximum Adverse Excursion). " +
        "Two modes: (A) Hypothetical — provide explicit legs with strikes, expiry, entry prices " +
        "(optional open_time/close_time HH:MM ET bound the path). " +
        "(B) Tradelog — provide block_id + trade_index to replay an existing trade from your data.",
      inputSchema: replayTradeSchema,
    },
    async (params) => {
      try {
        const result = await handleReplayTrade(params, baseDir, stores);

        const summary =
          `Replayed ${result.legs.length}-leg strategy from ${params.open_date ?? "trade dates"} to ${params.close_date ?? "trade dates"}: ` +
          `$${result.totalPnl.toFixed(2)} P&L, MFE=$${result.mfe.toFixed(2)}, MAE=$${result.mae.toFixed(2)}, ` +
          `${result.pnlPath.length} minute bars, greeks=${result.pnlPath[0]?.legGreeks ? "yes" : "no"}` +
          (result.earlyCloses ? `; closed early on ${result.earlyCloses.join(", ")}` : "");

        return createToolOutput(summary, result);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error replaying trade: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    },
  );
}
