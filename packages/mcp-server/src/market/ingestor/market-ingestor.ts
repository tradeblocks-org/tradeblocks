import type { MarketStores } from "../stores/index.ts";
import { isKnownNonTradingDay, isKnownTradingDay } from "../stores/coverage.ts";
import { NoMarketDataError } from "../stores/spot-store.ts";
import type { MarketDataProvider, BarRow, MinuteQuote } from "../../utils/market-provider.ts";
import { getProvider } from "../../utils/market-provider.ts";
import { MassiveProvider } from "../../utils/providers/massive.ts";
import { ThetaDataProvider } from "../../utils/providers/thetadata.ts";
import { extractRoot } from "../tickers/resolver.ts";
import { validateImportSelect } from "../../tools/sql.ts";
import { EARLY_CLOSE_TIME, knownEarlyClose } from "../../utils/early-close.ts";
import type {
  IngestBarsOptions,
  IngestQuotesOptions,
  IngestChainOptions,
  IngestOpenInterestOptions,
  IngestFlatFileOptions,
  ComputeVixContextOptions,
  RefreshOptions,
  IngestResult,
  IngestSkippedBatch,
  IngestStatus,
  RefreshResult,
  BulkProgressReporter,
} from "./types.ts";
import type { OiDailyRow, QuoteRow } from "../stores/types.ts";
import {
  applyQuoteGreeksParallel,
  type QuoteGreeksStats,
} from "../../utils/option-quote-greeks.ts";
import { runCanonicalProvenanceRefresh } from "../provenance/refresh-completion.ts";
import {
  affectedSessions,
  recomputeDependents,
  snapshotStoredOhlc,
  type AffectedByTicker,
  type RecomputedRange,
} from "../../utils/enrichment-recompute.ts";
import {
  PartitionRefusalError,
  describeRefusals,
  noteRefusal,
  type PartitionImportOptions,
} from "../../db/parquet-writer.ts";

export interface MarketIngestorDeps {
  stores: MarketStores;
  dataRoot: string;
  providerFactory?: () => MarketDataProvider;
}

type PendingQuotePartitions = Map<string, Map<string, Map<string, QuoteRow[]>>>;

// Keeps 79 full-session tickers (30,889 rows) together; checked after each complete ticker.
const PENDING_QUOTE_FLUSH_ROW_THRESHOLD = 32_768;

// When `applyQuoteGreeks` fails to resolve the underlying price for more than
// this fraction of the rows that actually attempted underlying-price lookup,
// the batch is suspected of a coverage gap (partial-day spot bars, missing
// chain partition, schema-filter mismatch). Such batches are dropped — they'd
// otherwise persist with intact bid/ask but null greeks, which silently
// corrupts the option_quotes store.
//
// Denominator is `missingUnderlyingRows + computedRows` — i.e. only rows that
// reached the underlying-lookup branch in compute mode. Rows skipped earlier
// (provider greeks already present, missing contract meta, provider-only mode)
// don't dilute the signal. This catches a real production leak: a mixed-source
// partition where one provider supplies inline greeks for 60% of rows and the
// remaining 40% all fail underlying lookup on a partial-day spot outage — a
// `missing/visited` ratio of 0.4 wouldn't trip the 0.5 threshold, but
// `missing/attempted` is 1.0 and does.
//
// On an early-close day, rows after the close with no underlying price are not
// counted as missing (see `enrichQuoteRows`).
//
// Tunable from telemetry: lower → more conservative (false-positives on
// genuinely-sparse chain reads); higher → more leakage of null-greeks rows.
// 0.5 means "half of the rows that needed compute failed to resolve the
// underlying price" — conservative enough that a few unresolved rows in a
// large compute batch don't trip it, aggressive enough that a partial-day
// spot outage (which sends the ratio to ~1.0) is caught immediately.
const COVERAGE_GAP_THRESHOLD = 0.5;

// Sibling of COVERAGE_GAP_THRESHOLD, distinct failure mode. Fires when
// underlying-price lookup SUCCEEDED but `computeQuoteGreeks` returned null for
// the majority of the rows that actually attempted the math (zero/negative
// option price, corrupt expiration → negative DTE, malformed strike grid).
// Without this guard those rows would mis-attribute as `coverage_gap` because
// they all flowed into `unresolvedRows`; coverage_gap's denominator
// (`missingUnderlyingRows + computedRows`) excludes math failures, so a
// math-only failure mode never tripped coverage_gap by itself, but a single
// missing-underlying row in the same partition would — labeling the trip
// "coverage gap" even though the bulk of the leak was BS-math corruption.
// Both guards can fire on the same partition when both subsets exceed their
// thresholds independently; see types.ts on the no-dedupe convention.
//
// Set to 0.5 for symmetry with COVERAGE_GAP_THRESHOLD. Tunable from telemetry
// independently — the two failure modes have different operational meanings
// (spot/chain coverage vs. quote/chain corruption) and may want different
// trip points later.
const COMPUTE_FAILURE_THRESHOLD = 0.5;

function coverageGapEntry(
  stats: QuoteGreeksStats,
  batch: { underlying: string; date: string; ticker?: string; rows: number },
): IngestSkippedBatch | null {
  const attemptedRows = stats.missingUnderlyingRows + stats.computedRows;
  if (attemptedRows <= 0) return null;
  const ratio = stats.missingUnderlyingRows / attemptedRows;
  if (ratio <= COVERAGE_GAP_THRESHOLD) return null;
  const message =
    `underlying-price coverage gap: ${stats.missingUnderlyingRows}/${attemptedRows} rows ` +
    `missing underlying price (ratio=${ratio.toFixed(2)}, threshold=${COVERAGE_GAP_THRESHOLD.toFixed(2)})`;
  return {
    underlying: batch.underlying,
    date: batch.date,
    ...(batch.ticker ? { ticker: batch.ticker } : {}),
    rows: batch.rows,
    reason: "coverage_gap",
    error: message,
    resolveRatio: ratio,
  };
}

function computeFailureEntry(
  stats: QuoteGreeksStats,
  batch: { underlying: string; date: string; ticker?: string; rows: number },
): IngestSkippedBatch | null {
  const attemptedRows = stats.mathFailedRows + stats.computedRows;
  if (attemptedRows <= 0) return null;
  const ratio = stats.mathFailedRows / attemptedRows;
  if (ratio <= COMPUTE_FAILURE_THRESHOLD) return null;
  const message =
    `compute failure: ${stats.mathFailedRows}/${attemptedRows} rows failed ` +
    `black-scholes math after underlying-price lookup succeeded ` +
    `(ratio=${ratio.toFixed(2)}, threshold=${COMPUTE_FAILURE_THRESHOLD.toFixed(2)})`;
  return {
    underlying: batch.underlying,
    date: batch.date,
    ...(batch.ticker ? { ticker: batch.ticker } : {}),
    rows: batch.rows,
    reason: "compute_failure",
    error: message,
    resolveRatio: ratio,
  };
}

function providerErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const STORED_DATA_KEPT = "stored_data_kept";
const CHAIN_REFUSED = "chain_refused";

const TIMESPAN_MINUTES: Readonly<Record<string, number>> = {
  "1m": 1,
  "5m": 5,
  "15m": 15,
  "1h": 60,
  "1d": 1440,
};

/** A later failure must not hide what was refused before it in the same run. */
function withEarlierRefusals(error: unknown, refusals: readonly string[]): unknown {
  if (refusals.length === 0) return error;
  return new Error(
    `${providerErrorMessage(error)}; refused before that: ${describeRefusals(refusals)}`,
    { cause: error },
  );
}

function withRefusals(
  result: IngestResult,
  refusals: readonly string[],
  reason = STORED_DATA_KEPT,
): IngestResult {
  if (refusals.length === 0) return result;
  return {
    ...result,
    status: "error",
    error: [result.error, describeRefusals(refusals)].filter(Boolean).join("; "),
    details: { ...(result.details ?? {}), reason, refusals: [...refusals] },
  };
}

function unsupportedProviderResult(
  provider: MarketDataProvider,
  operation: "bars" | "quotes" | "chain",
  target: string,
  reason: string,
  originalError: string,
): IngestResult {
  return {
    status: "unsupported",
    rowsWritten: 0,
    error: `Provider ${provider.name} does not support ${operation} for ${target}: ${reason}`,
    details: {
      provider: provider.name,
      operation,
      target,
      reason,
      originalError,
    },
  };
}

export class MarketIngestor {
  private readonly deps: MarketIngestorDeps;
  /** Changed sessions of a run that recomputes once at its end; see deferRecompute(). */
  private deferred: AffectedByTicker | null = null;
  private lastSection: Promise<unknown> = Promise.resolve();
  constructor(deps: MarketIngestorDeps) {
    this.deps = deps;
  }

  /**
   * Hold back the recompute of later sessions until recomputeDeferred(), so a
   * run over many days does it once.
   */
  deferRecompute(): void {
    this.deferred ??= new Map();
  }

  /**
   * Recompute every later session that depends on a daily bar changed since
   * deferRecompute(). Call it even when the run failed part-way: the bars
   * already written still changed.
   */
  async recomputeDeferred(): Promise<RecomputedRange[]> {
    const affected = this.deferred;
    if (!affected) return [];
    this.deferred = null;
    try {
      return await this.recompute(affected);
    } catch (error) {
      this.deferred ??= affected;
      throw error;
    }
  }

  /**
   * Run one write or recompute at a time. One server shares this ingestor, and
   * a recompute that read prices before another call replaced them could
   * otherwise publish after that call's own recompute.
   */
  private exclusive<T>(section: () => Promise<T>): Promise<T> {
    const run = this.lastSection.then(section);
    this.lastSection = run.catch(() => undefined);
    return run;
  }

  private recompute(affected: AffectedByTicker): Promise<RecomputedRange[]> {
    if (affected.size === 0) return Promise.resolve([]);
    return this.exclusive(() => recomputeDependents(this.deps.stores, affected));
  }

  /**
   * Run an operation that may change daily bars, then recompute the sessions
   * that depend on them, also when it failed part-way. Each operation keeps its
   * own list, so overlapping calls cannot drop each other's.
   */
  private async withRecompute<T>(
    operation: (affected: AffectedByTicker) => Promise<T>,
  ): Promise<T> {
    const affected: AffectedByTicker = this.deferred ?? new Map();
    // A deferred run settles its own list, unless it already did so meanwhile.
    const settle = async () => {
      if (affected !== this.deferred) await this.recompute(affected);
    };
    let result: T;
    try {
      result = await operation(affected);
    } catch (error) {
      try {
        await settle();
      } catch (recomputeError) {
        throw new AggregateError(
          [error, recomputeError],
          `${providerErrorMessage(error)}; later sessions were not recomputed: ` +
            providerErrorMessage(recomputeError),
        );
      }
      throw error;
    }
    await settle();
    return result;
  }

  /** Write one ticker's bars and note the sessions they change. */
  private writeSpot<T>(
    affected: AffectedByTicker | null,
    ticker: string,
    first: string,
    last: string,
    write: () => Promise<T>,
  ): Promise<T> {
    return this.exclusive(async () => {
      if (!affected) return write();
      const { stores } = this.deps;
      const before = await snapshotStoredOhlc(stores, ticker, first, last);
      try {
        return await write();
      } finally {
        // Also after a failed write: the dates before it did change.
        const changed = affectedSessions(
          before,
          await snapshotStoredOhlc(stores, ticker, first, last),
        );
        const known = affected.get(ticker);
        if (changed) {
          affected.set(ticker, {
            first: known && known.first < changed.first ? known.first : changed.first,
            last: known && known.last > changed.last ? known.last : changed.last,
          });
        }
      }
    });
  }

  ingestBars(opts: IngestBarsOptions): Promise<IngestResult> {
    return this.withRecompute((affected) => this.writeBarsAndEnrich(opts, affected));
  }

  private async writeBarsAndEnrich(
    opts: IngestBarsOptions,
    affected: AffectedByTicker,
  ): Promise<IngestResult> {
    const provider = this.resolveProvider(opts.provider);
    const timespan = opts.timespan ?? "1d";

    if (opts.dryRun) {
      return { status: "skipped", rowsWritten: 0, details: { reason: "dry_run" } };
    }

    let totalRows = 0;
    let minDate: string | undefined;
    let maxDate: string | undefined;
    const refusals: string[] = [];
    const providerTimespan = this.timespanToProviderArgs(timespan);

    for (const ticker of opts.tickers) {
      const normalizedTicker = ticker.toUpperCase();
      const assetClass = this.detectAssetClass(normalizedTicker);
      const unsupported = this.preflightProviderSupport(
        provider,
        "bars",
        normalizedTicker,
        assetClass,
        providerTimespan,
      );
      if (unsupported) return withRefusals(unsupported, refusals);
      let bars: BarRow[];
      try {
        bars = await provider.fetchBars({
          ticker: normalizedTicker,
          from: opts.from,
          to: opts.to,
          ...providerTimespan,
          assetClass,
        });
      } catch (error) {
        const mapped = this.mapProviderFailure(
          provider,
          "bars",
          normalizedTicker,
          error,
          assetClass,
        );
        if (mapped) return withRefusals(mapped, refusals);
        throw withEarlierRefusals(error, refusals);
      }

      if (bars.length === 0) continue;

      const byDate = this.groupBarsByDate(bars);
      const written = [...byDate.keys()].sort();
      await this.writeSpot(
        opts.skipEnrichment ? null : affected,
        normalizedTicker,
        written[0],
        written[written.length - 1],
        async () => {
          for (const [date, dayBars] of byDate) {
            const refused = await noteRefusal(refusals, () =>
              this.deps.stores.spot.writeBars(normalizedTicker, date, dayBars, {
                barMinutes: TIMESPAN_MINUTES[timespan],
              }),
            );
            if (refused > 0) continue;
            totalRows += dayBars.length;
            if (!minDate || date < minDate) minDate = date;
            if (!maxDate || date > maxDate) maxDate = date;
          }
        },
      );
    }

    const enrichment =
      opts.skipEnrichment || !minDate
        ? null
        : await this.triggerPerTickerEnrichment(opts.tickers, minDate, maxDate!);

    return withRefusals(
      {
        status: "ok",
        rowsWritten: totalRows,
        dateRange: minDate ? { from: minDate, to: maxDate! } : undefined,
        enrichment,
      },
      refusals,
    );
  }

  private resolveProvider(override?: "massive" | "thetadata"): MarketDataProvider {
    // Priority: per-call override > injected factory > env-driven singleton.
    if (override) {
      return override === "thetadata" ? new ThetaDataProvider() : new MassiveProvider();
    }
    if (this.deps.providerFactory) return this.deps.providerFactory();
    return getProvider();
  }

  private timespanToProviderArgs(timespan: string): {
    timespan: "day" | "minute" | "hour";
    multiplier: number;
  } {
    switch (timespan) {
      case "1d":
        return { timespan: "day", multiplier: 1 };
      case "1m":
        return { timespan: "minute", multiplier: 1 };
      case "5m":
        return { timespan: "minute", multiplier: 5 };
      case "15m":
        return { timespan: "minute", multiplier: 15 };
      case "1h":
        return { timespan: "hour", multiplier: 1 };
      default:
        throw new Error(`Unknown timespan: ${timespan}`);
    }
  }

  private detectAssetClass(ticker: string): "stock" | "index" | "option" {
    const VIX_FAMILY = new Set(["VIX", "VIX9D", "VIX1D", "VIX3M", "VXN", "SPX", "NDX"]);
    if (VIX_FAMILY.has(ticker)) return "index";
    if (/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(ticker)) return "option";
    return "stock";
  }

  private groupBarsByDate(bars: BarRow[]): Map<string, BarRow[]> {
    const map = new Map<string, BarRow[]>();
    for (const bar of bars) {
      const list = map.get(bar.date) ?? [];
      list.push(bar);
      map.set(bar.date, list);
    }
    return map;
  }

  private async triggerPerTickerEnrichment(
    tickers: string[],
    from: string,
    to: string,
  ): Promise<{ from: string; to: string }> {
    for (const ticker of tickers) {
      await this.exclusive(() => this.deps.stores.enriched.compute(ticker.toUpperCase(), from, to));
    }
    return { from, to };
  }

  private mapProviderFailure(
    provider: MarketDataProvider,
    operation: "bars" | "quotes" | "chain",
    target: string,
    error: unknown,
    assetClass?: "stock" | "index" | "option",
  ): IngestResult | null {
    const message = providerErrorMessage(error);
    if (
      provider.name === "massive" &&
      assetClass === "index" &&
      /(TimeoutError|aborted due to timeout|timed out)/i.test(message)
    ) {
      const reason =
        operation === "chain"
          ? "current Massive provider path does not reliably support index option-chain refreshes"
          : "current Massive provider path does not reliably support index data for this request";
      return unsupportedProviderResult(provider, operation, target, reason, message);
    }
    if (provider.name === "massive" && /HTTP 403 Forbidden/.test(message)) {
      const reason =
        assetClass === "index"
          ? "current Massive account/tier does not permit index data for this request"
          : "current Massive account/tier does not permit this request";
      return unsupportedProviderResult(provider, operation, target, reason, message);
    }
    return null;
  }

  private preflightProviderSupport(
    provider: MarketDataProvider,
    operation: "bars" | "quotes" | "chain",
    target: string,
    assetClass?: "stock" | "index" | "option",
    barRequest?: { timespan: "day" | "minute" | "hour"; multiplier: number },
  ): IngestResult | null {
    if (operation === "bars" && barRequest) {
      const caps = provider.capabilities();
      if (barRequest.timespan === "day" && !caps.dailyBars) {
        return unsupportedProviderResult(
          provider,
          operation,
          target,
          "provider capabilities report it does not support daily bars",
          "preflight: dailyBars=false",
        );
      }
      if (barRequest.timespan !== "day" && (!caps.tradeBars || !caps.minuteBars)) {
        return unsupportedProviderResult(
          provider,
          operation,
          target,
          "provider capabilities report it does not support minute bars",
          `preflight: tradeBars=${String(caps.tradeBars)} minuteBars=${String(caps.minuteBars)}`,
        );
      }
    }

    if (provider.name === "massive" && assetClass === "index") {
      if (operation === "bars") {
        return unsupportedProviderResult(
          provider,
          operation,
          target,
          "current Massive provider path does not support index bar refreshes for this underlying",
          "preflight: index bar refreshes are disabled for Massive",
        );
      }
      if (operation === "chain") {
        return unsupportedProviderResult(
          provider,
          operation,
          target,
          "current Massive provider path does not support index option-chain refreshes for this underlying",
          "preflight: index option-chain refreshes are disabled for Massive",
        );
      }
    }
    return null;
  }

  private async applyCoverageFallback(
    dataset: "spot" | "chain",
    symbol: string,
    asOf: string,
    result: IngestResult,
  ): Promise<IngestResult> {
    if (result.status !== "unsupported" && result.status !== "error") {
      return result;
    }
    // New rows that were refused are a failure to report, not a cache hit.
    if (result.details?.refusals) return result;

    try {
      const coverage =
        dataset === "spot"
          ? await this.deps.stores.spot.getCoverage(symbol.toUpperCase(), asOf, asOf)
          : await this.deps.stores.chain.getCoverage(symbol.toUpperCase(), asOf, asOf);
      if (coverage.totalDates <= 0) return result;

      return {
        status: "skipped",
        rowsWritten: 0,
        dateRange: { from: asOf, to: asOf },
        details: {
          ...(result.details ?? {}),
          reason: "using_cached_coverage",
          dataset,
          symbol: symbol.toUpperCase(),
          originalStatus: result.status,
          cachedCoverage: {
            totalDates: coverage.totalDates,
            earliest: coverage.earliest,
            latest: coverage.latest,
          },
        },
      };
    } catch {
      return result;
    }
  }

  private async enforceSpotRefreshCompleteness(
    symbol: string,
    asOf: string,
    result: IngestResult,
  ): Promise<IngestResult> {
    if (result.rowsWritten > 0 || result.status !== "ok") return result;

    try {
      const coverage = await this.deps.stores.spot.getCoverage(symbol.toUpperCase(), asOf, asOf);
      if (coverage.totalDates > 0) {
        return {
          status: "skipped",
          rowsWritten: 0,
          dateRange: { from: asOf, to: asOf },
          details: {
            ...(result.details ?? {}),
            reason: "using_cached_coverage",
            dataset: "spot",
            symbol: symbol.toUpperCase(),
            originalStatus: result.status,
            cachedCoverage: {
              totalDates: coverage.totalDates,
              earliest: coverage.earliest,
              latest: coverage.latest,
            },
          },
        };
      }
    } catch {
      // A failed coverage read cannot prove that the requested partition exists.
    }

    return {
      status: "error",
      rowsWritten: 0,
      error: `Spot refresh for ${symbol.toUpperCase()} on ${asOf} returned zero rows and exact-date coverage remains absent`,
      details: {
        ...(result.details ?? {}),
        reason: "zero_rows",
        dataset: "spot",
        symbol: symbol.toUpperCase(),
        asOf,
      },
    };
  }

  private quoteGreeksSourceForProvider(
    provider: MarketDataProvider,
  ): "massive" | "thetadata" | undefined {
    if (provider.name === "massive" || provider.name === "thetadata") {
      return provider.name;
    }
    return undefined;
  }

  private async enrichQuoteRows(
    underlying: string,
    date: string,
    rows: QuoteRow[],
    defaultProviderSource?: "massive" | "thetadata",
  ): Promise<{ rows: QuoteRow[]; stats: QuoteGreeksStats }> {
    if (rows.length === 0) {
      return {
        rows,
        stats: {
          rowsVisited: 0,
          existingGreeksRows: 0,
          computedRows: 0,
          missingContractRows: 0,
          missingUnderlyingRows: 0,
          mathFailedRows: 0,
          unresolvedRows: 0,
        },
      };
    }

    const [contracts, underlyingBars] = await Promise.all([
      this.deps.stores.chain.readChain(underlying, date),
      this.deps.stores.spot.readBars(underlying, date, date).catch((error: unknown) => {
        // The first quote import into an empty folder has no prices to read yet.
        if (error instanceof NoMarketDataError) return [];
        throw error;
      }),
    ]);

    const contractByTicker = new Map(
      contracts.map((contract) => [contract.ticker, contract] as const),
    );
    const underlyingPriceByTime = new Map<string, number>();
    for (const bar of underlyingBars) {
      if (bar.date !== date || !bar.time || !(bar.open > 0)) continue;
      const time = bar.time.slice(0, 5);
      if (!underlyingPriceByTime.has(time)) {
        underlyingPriceByTime.set(time, bar.open);
      }
    }

    // On a half day the quotes run past the underlying's last bar, so those rows
    // have no price by design and are not a gap. Counted where the lookup happens,
    // so only rows that reached it are taken out of the coverage check.
    const halfDay = knownEarlyClose(date);
    let unpricedAfterClose = 0;

    const stats = await applyQuoteGreeksParallel({
      rows,
      getDate: (row) => row.timestamp.slice(0, 10),
      getTime: (row) => row.timestamp.slice(11, 16),
      getMid: (row) => (row.bid + row.ask) / 2,
      getContractMeta: (row) => {
        const contract = contractByTicker.get(row.occ_ticker);
        if (!contract) return undefined;
        return {
          contract_type: contract.contract_type,
          strike: contract.strike,
          expiration: contract.expiration,
        };
      },
      getUnderlyingPrice: (_rowDate, time) => {
        const price = underlyingPriceByTime.get(time);
        if (price === undefined && halfDay && time > EARLY_CLOSE_TIME) unpricedAfterClose++;
        return price;
      },
      mode: "auto",
      defaultProviderSource,
    });
    stats.missingUnderlyingRows -= unpricedAfterClose;

    return { rows, stats };
  }

  async ingestQuotes(opts: IngestQuotesOptions): Promise<IngestResult> {
    const hasTickers = opts.tickers && opts.tickers.length > 0;
    const hasUnderlyings = opts.underlyings && opts.underlyings.length > 0;
    if (hasTickers === hasUnderlyings) {
      return {
        status: "error",
        rowsWritten: 0,
        error: "ingestQuotes requires exactly one of { tickers, underlyings } to be non-empty",
      };
    }

    const provider = this.resolveProvider(opts.provider);

    // Dispatch decisions live on the per-mode paths below — the per-ticker
    // path gates on `typeof provider.fetchQuotes === "function"` (line ~377);
    // the bulk-by-underlying path gates on `caps.bulkByRoot` + `fetchBulkQuotes`
    // (line ~429). A unified `caps.quotes` gate would (a) reject Massive on
    // Developer plan even though its fetchQuotes has tier-aware fallback, and
    // (b) reject any future bulk-only provider that doesn't implement the
    // per-ticker fetchQuotes method. Provenance — "is this NBBO-grade?" — is
    // captured per-row via the QuoteRow.source column.

    if (opts.dryRun) {
      return { status: "skipped", rowsWritten: 0, details: { reason: "dry_run" } };
    }

    return hasUnderlyings
      ? this.ingestQuotesByUnderlying(
          provider,
          opts.underlyings!,
          opts.from,
          opts.to,
          opts.onProgress,
        )
      : this.ingestQuotesByTicker(provider, opts.tickers!, opts.from, opts.to);
  }

  /**
   * Per-ticker path: fetch receipts over [from, to], then write complete dates.
   * Massive reports per-date outcomes; failed dates contain no cacheable rows.
   * Providers without receipt support retain their existing output.
   */
  private async ingestQuotesByTicker(
    provider: MarketDataProvider,
    tickers: string[],
    from: string,
    to: string,
  ): Promise<IngestResult> {
    if (typeof provider.fetchQuotes !== "function") {
      return {
        status: "unsupported",
        rowsWritten: 0,
        error: `Provider ${provider.name} does not implement fetchQuotes (per-ticker path)`,
      };
    }

    let totalRows = 0;
    let minDate: string | undefined;
    let maxDate: string | undefined;
    const skipped: IngestSkippedBatch[] = [];
    const requests: NonNullable<IngestResult["requests"]> = [];
    const pending: PendingQuotePartitions = new Map();
    let pendingRows = 0;
    const refusals: string[] = [];
    let stopped: IngestResult | undefined;

    try {
      for (const ticker of tickers) {
        let quotes: Map<string, MinuteQuote>;
        try {
          const firstRequest = requests.length;
          quotes = await provider.fetchQuotes(ticker, from, to, (receipt) => {
            requests.push({ ticker, ...receipt, rows: 0 });
          });
          const rowsByDate = new Map<string, number>();
          for (const key of quotes.keys()) {
            const date = key.slice(0, 10);
            rowsByDate.set(date, (rowsByDate.get(date) ?? 0) + 1);
          }
          for (let i = firstRequest; i < requests.length; i++) {
            requests[i].rows = rowsByDate.get(requests[i].date) ?? 0;
          }
        } catch (error) {
          const mapped = this.mapProviderFailure(provider, "quotes", ticker, error, "option");
          if (!mapped) throw withEarlierRefusals(error, refusals);
          stopped = mapped;
          break;
        }
        const written = await this.collectQuotesForTicker(provider, ticker, quotes, pending);
        pendingRows += written.pendingRowsDelta;
        if (pendingRows >= PENDING_QUOTE_FLUSH_ROW_THRESHOLD) {
          try {
            totalRows -= await this.publishQuotePartitions(pending, refusals);
          } finally {
            // Do not retry an unsuccessful publication in the outer finally flush.
            pending.clear();
            pendingRows = 0;
          }
        }
        totalRows += written.rowsWritten;
        if (written.minDate && (!minDate || written.minDate < minDate)) minDate = written.minDate;
        if (written.maxDate && (!maxDate || written.maxDate > maxDate)) maxDate = written.maxDate;
        if (written.skipped.length > 0) skipped.push(...written.skipped);
      }
    } finally {
      // Earlier successful tickers must persist even if a later provider request fails.
      totalRows -= await this.publishQuotePartitions(pending, refusals);
    }
    if (stopped) return withRefusals(stopped, refusals);

    const failedRequests = requests.filter((request) => request.outcome === "error").length;
    return withRefusals(
      {
        status:
          failedRequests > 0
            ? failedRequests === requests.length
              ? "error"
              : "partial"
            : skipped.length > 0
              ? "partial"
              : "ok",
        rowsWritten: totalRows,
        dateRange: minDate ? { from: minDate, to: maxDate! } : undefined,
        ...(skipped.length > 0 ? { skipped } : {}),
        ...(requests.length > 0 ? { requests } : {}),
        ...(failedRequests > 0
          ? { error: `${failedRequests} quote request(s) failed; see requests[]` }
          : {}),
      },
      refusals,
    );
  }

  /**
   * Bulk path: provider-specific full-chain quote fetch for each
   * (underlying, date). ThetaData MDDS uses bounded per-contract batches;
   * other providers may use different bulk shapes. Capability-gated on
   * `bulkByRoot` + presence of `fetchBulkQuotes`.
   */
  private async ingestQuotesByUnderlying(
    provider: MarketDataProvider,
    underlyings: string[],
    from: string,
    to: string,
    onProgress?: BulkProgressReporter,
  ): Promise<IngestResult> {
    const caps = provider.capabilities();
    if (!caps.bulkByRoot || typeof provider.fetchBulkQuotes !== "function") {
      return {
        status: "unsupported",
        rowsWritten: 0,
        error: `Provider ${provider.name} does not support bulk-by-underlying quotes (capability.bulkByRoot=${caps.bulkByRoot})`,
      };
    }

    const dates = this.enumerateDates(from, to);
    let totalRows = 0;
    let minDate: string | undefined;
    let maxDate: string | undefined;
    const skipped: IngestSkippedBatch[] = [];
    const refusals: string[] = [];

    for (const underlying of underlyings) {
      const upperUnderlying = underlying.toUpperCase();
      for (const date of dates) {
        const drain = await this.drainBulkQuotes(
          provider,
          upperUnderlying,
          date,
          refusals,
          onProgress,
        ).catch((error: unknown) => {
          throw withEarlierRefusals(error, refusals);
        });
        if (drain.rowsWritten > 0) {
          totalRows += drain.rowsWritten;
          if (!minDate || date < minDate) minDate = date;
          if (!maxDate || date > maxDate) maxDate = date;
        }
        if (drain.skipped.length > 0) skipped.push(...drain.skipped);
        // Always emit a date-flushed event — even on 0 rows — so callers see
        // predictable progress even for empty dates (holidays, missing data).
        await this.safeEmit(onProgress, {
          kind: "date-flushed",
          underlying: upperUnderlying,
          date,
          rowsWritten: drain.rowsWritten,
        });
      }
    }

    return withRefusals(
      {
        status: skipped.length > 0 ? "partial" : "ok",
        rowsWritten: totalRows,
        dateRange: minDate ? { from: minDate, to: maxDate! } : undefined,
        ...(skipped.length > 0 ? { skipped } : {}),
      },
      refusals,
    );
  }

  /**
   * Invoke a progress reporter without ever letting its errors fail the
   * ingest. Awaits promise-returning reporters so async back-pressure works.
   */
  private async safeEmit(
    reporter: BulkProgressReporter | undefined,
    event: Parameters<BulkProgressReporter>[0],
  ): Promise<void> {
    if (!reporter) return;
    try {
      await reporter(event);
    } catch {
      // best-effort: progress must never fail the ingest
    }
  }

  /**
   * Consume the entire bulk-quote stream for one (underlying, date) and write
   * once at the end. writeQuotes compares a contract's vendor and minutes with
   * what is stored, so it must see all of the contract's rows in one batch.
   * Peak heap is ~O(rows × row-size) per underlying per day (~700MB for a full
   * SPX day), matching the old wildcard-bulk drain script.
   */
  private async drainBulkQuotes(
    provider: MarketDataProvider,
    upperUnderlying: string,
    date: string,
    refusals: string[],
    onProgress?: BulkProgressReporter,
  ): Promise<{ rowsWritten: number; skipped: IngestSkippedBatch[] }> {
    // Tickers → resolved underlying mapping is cached per call; the typical
    // case is all contracts mapping to the same underlying (e.g. SPX + SPXW
    // → "SPX"), so the per-underlying bucket is almost always a single key.
    const tickerRegistry = this.deps.stores.quote.tickers;
    // Resolve the request underlying through the same registry so rows are
    // compared against the canonical target — lets callers pass a root like
    // "SPXW" and still have rows resolving to "SPX" match correctly.
    const expectedUnderlying = tickerRegistry.resolve(upperUnderlying);
    const resolvedCache = new Map<string, string>();
    const bucket = new Map<string, QuoteRow[]>();

    // Build the per-(root,right) completion hook that fans provider-side
    // group completions out to the transport-aware reporter. The provider
    // wraps the invocation in its own try/catch so an upstream reporter
    // throw can't corrupt the stream — we still wrap here as a second
    // safety net (in case the provider forgets).
    const onGroupComplete = onProgress
      ? (info: {
          root: string;
          right: "call" | "put";
          date: string;
          status: "ok" | "error";
          phase?: "checkpoint" | "complete";
          completedContracts?: number;
          totalContracts?: number;
        }) => {
          // Fire-and-forget — provider callsite is synchronous; async work
          // is scheduled on the next microtask. Any failure is swallowed by
          // safeEmit so progress remains best-effort.
          void this.safeEmit(onProgress, {
            kind: "group",
            underlying: upperUnderlying,
            root: info.root,
            right: info.right,
            date: info.date,
            status: info.status,
            phase: info.phase,
            completedContracts: info.completedContracts,
            totalContracts: info.totalContracts,
          });
        }
      : undefined;

    const stream = provider.fetchBulkQuotes!({
      underlying: upperUnderlying,
      date,
      onGroupComplete,
    });
    for await (const chunk of stream) {
      for (const row of chunk) {
        const root = extractRoot(row.ticker);
        let resolvedUnderlying = resolvedCache.get(root);
        if (resolvedUnderlying === undefined) {
          resolvedUnderlying = tickerRegistry.resolve(root);
          resolvedCache.set(root, resolvedUnderlying);
        }
        // Defense-in-depth: a row cannot silently land in a different underlying
        // than the one we requested. This trips when extractRoot fails to parse
        // a non-standard ticker format and the identity-fallback returns the raw
        // ticker as a "root" that then identity-resolves to itself. Without this
        // guard, 68 partitions on 2024-07-09 leaked into underlying=SPX<OCC>/
        // folders (see resolver.ts OCC_RE for the regex that must stay in sync).
        if (resolvedUnderlying !== expectedUnderlying) {
          throw new Error(
            `[drainBulkQuotes] root resolution mismatch: row.ticker="${row.ticker}" ` +
              `extractedRoot="${root}" resolvedUnderlying="${resolvedUnderlying}" ` +
              `expectedUnderlying="${expectedUnderlying}" (request underlying="${upperUnderlying}", date="${date}"). ` +
              `A row must resolve to the same underlying as the ingest request. ` +
              `If this ticker format is legitimate, extend OCC_RE in resolver.ts to parse it.`,
          );
        }
        let list = bucket.get(resolvedUnderlying);
        if (!list) {
          list = [];
          bucket.set(resolvedUnderlying, list);
        }
        list.push({
          occ_ticker: row.ticker,
          timestamp: row.timestamp,
          bid: row.bid,
          ask: row.ask,
          delta: row.delta ?? null,
          gamma: row.gamma ?? null,
          theta: row.theta ?? null,
          vega: row.vega ?? null,
          iv: row.iv ?? null,
          greeks_source: row.greeks_source ?? null,
          greeks_revision: row.greeks_revision ?? null,
          rate_type: row.rate_type ?? null,
          rate_value: row.rate_value ?? null,
          gamma_source: row.gamma_source ?? null,
        });
      }
    }

    let totalRows = 0;
    const skipped: IngestSkippedBatch[] = [];
    for (const [resolvedUnderlying, rows] of bucket) {
      if (rows.length === 0) continue;
      let enriched: { rows: QuoteRow[]; stats: QuoteGreeksStats };
      try {
        enriched = await this.enrichQuoteRows(
          resolvedUnderlying,
          date,
          rows,
          this.quoteGreeksSourceForProvider(provider),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Warn is still emitted for live tail-following — the load-bearing
        // signal is `result.skipped[]` / `status: "partial"`.
        console.warn("[drainBulkQuotes] enrichQuoteRows failed; skipping batch", {
          underlying: resolvedUnderlying,
          date,
          rows: rows.length,
          error: message,
        });
        skipped.push({
          underlying: resolvedUnderlying,
          date,
          rows: rows.length,
          reason: "read_failed",
          error: message,
        });
        continue;
      }
      const gap = coverageGapEntry(enriched.stats, {
        underlying: resolvedUnderlying,
        date,
        rows: rows.length,
      });
      const computeFailure = computeFailureEntry(enriched.stats, {
        underlying: resolvedUnderlying,
        date,
        rows: rows.length,
      });
      if (gap) {
        console.warn("[drainBulkQuotes] coverage gap; skipping batch", {
          underlying: resolvedUnderlying,
          date,
          rows: rows.length,
          resolveRatio: gap.resolveRatio,
        });
        skipped.push(gap);
      }
      if (computeFailure) {
        console.warn("[drainBulkQuotes] compute failure; skipping batch", {
          underlying: resolvedUnderlying,
          date,
          rows: rows.length,
          resolveRatio: computeFailure.resolveRatio,
        });
        skipped.push(computeFailure);
      }
      if (gap || computeFailure) continue;
      const refusedRows = await noteRefusal(refusals, () =>
        this.deps.stores.quote.writeQuotes(resolvedUnderlying, date, enriched.rows),
      );
      totalRows += rows.length - refusedRows;
    }
    return { rowsWritten: totalRows, skipped };
  }

  private async collectQuotesForTicker(
    provider: MarketDataProvider,
    ticker: string,
    quotes: Map<string, MinuteQuote>,
    pending: PendingQuotePartitions,
  ): Promise<{
    rowsWritten: number;
    pendingRowsDelta: number;
    minDate?: string;
    maxDate?: string;
    skipped: IngestSkippedBatch[];
  }> {
    const root = extractRoot(ticker);
    const underlying = this.deps.stores.quote.tickers.resolve(root);

    const byDate = new Map<string, QuoteRow[]>();
    for (const [key, quote] of quotes) {
      const spaceIdx = key.indexOf(" ");
      if (spaceIdx === -1) continue;
      const date = key.slice(0, spaceIdx);
      const list = byDate.get(date) ?? [];
      list.push({
        occ_ticker: ticker,
        timestamp: key,
        bid: quote.bid,
        ask: quote.ask,
        source: quote.source ?? null,
        delta: quote.delta ?? null,
        gamma: quote.gamma ?? null,
        theta: quote.theta ?? null,
        vega: quote.vega ?? null,
        iv: quote.iv ?? null,
        greeks_source: quote.greeks_source ?? null,
        greeks_revision: quote.greeks_revision ?? null,
        rate_type: quote.rate_type ?? null,
        rate_value: quote.rate_value ?? null,
        gamma_source: quote.gamma_source ?? null,
      });
      byDate.set(date, list);
    }

    let rowsWritten = 0;
    let pendingRowsDelta = 0;
    let minDate: string | undefined;
    let maxDate: string | undefined;
    const skipped: IngestSkippedBatch[] = [];
    for (const [date, rows] of byDate) {
      let enriched: { rows: QuoteRow[]; stats: QuoteGreeksStats };
      try {
        enriched = await this.enrichQuoteRows(
          underlying,
          date,
          rows,
          this.quoteGreeksSourceForProvider(provider),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Warn is still emitted for live tail-following — the load-bearing
        // signal is `result.skipped[]` / `status: "partial"`.
        console.warn("[collectQuotesForTicker] enrichQuoteRows failed; skipping batch", {
          underlying,
          date,
          ticker,
          rows: rows.length,
          error: message,
        });
        skipped.push({
          underlying,
          date,
          ticker,
          rows: rows.length,
          reason: "read_failed",
          error: message,
        });
        continue;
      }
      const gap = coverageGapEntry(enriched.stats, {
        underlying,
        date,
        ticker,
        rows: rows.length,
      });
      const computeFailure = computeFailureEntry(enriched.stats, {
        underlying,
        date,
        ticker,
        rows: rows.length,
      });
      if (gap) {
        console.warn("[collectQuotesForTicker] coverage gap; skipping batch", {
          underlying,
          date,
          ticker,
          rows: rows.length,
          resolveRatio: gap.resolveRatio,
        });
        skipped.push(gap);
      }
      if (computeFailure) {
        console.warn("[collectQuotesForTicker] compute failure; skipping batch", {
          underlying,
          date,
          ticker,
          rows: rows.length,
          resolveRatio: computeFailure.resolveRatio,
        });
        skipped.push(computeFailure);
      }
      if (gap || computeFailure) continue;
      let dates = pending.get(underlying);
      if (!dates) {
        dates = new Map();
        pending.set(underlying, dates);
      }
      let tickers = dates.get(date);
      if (!tickers) {
        tickers = new Map();
        dates.set(date, tickers);
      }
      // Repeated ticker arguments keep the last accepted batch, just as repeated writes did.
      pendingRowsDelta += enriched.rows.length - (tickers.get(ticker)?.length ?? 0);
      tickers.set(ticker, enriched.rows);
      rowsWritten += rows.length;
      if (!minDate || date < minDate) minDate = date;
      if (!maxDate || date > maxDate) maxDate = date;
    }
    return { rowsWritten, pendingRowsDelta, minDate, maxDate, skipped };
  }

  /** @returns rows the store refused; their partitions are named in `refusals`. */
  private async publishQuotePartitions(
    pending: PendingQuotePartitions,
    refusals: string[],
  ): Promise<number> {
    let refusedRows = 0;
    for (const [underlying, dates] of pending) {
      for (const [date, tickers] of dates) {
        const rows: QuoteRow[] = [];
        for (const batch of tickers.values()) {
          for (const row of batch) rows.push(row);
        }
        refusedRows += await noteRefusal(refusals, () =>
          this.deps.stores.quote.writeQuotes(underlying, date, rows),
        );
      }
    }
    return refusedRows;
  }

  async ingestChain(opts: IngestChainOptions): Promise<IngestResult> {
    const provider = this.resolveProvider(opts.provider);

    if (typeof provider.fetchContractList !== "function") {
      return {
        status: "unsupported",
        rowsWritten: 0,
        error: `Provider ${provider.name} does not support fetchContractList`,
      };
    }

    if (opts.dryRun) {
      return { status: "skipped", rowsWritten: 0, details: { reason: "dry_run" } };
    }

    // Fetch the chain as of each trading date in [from, to]. A range normally spans
    // weekends, so days without trading are left out and listed, not failed.
    const allDates = this.enumerateDates(opts.from, opts.to);
    const nonTradingDays = allDates.filter(isKnownNonTradingDay);
    const dates = allDates.filter((date) => !isKnownNonTradingDay(date));
    const listed = nonTradingDays.length > 0 ? { nonTradingDays } : undefined;
    if (dates.length === 0 && nonTradingDays.length > 0) {
      return {
        status: "skipped",
        rowsWritten: 0,
        details: { reason: "non_trading_day", ...listed },
      };
    }

    let totalRows = 0;
    const refusals: string[] = [];
    // Weekdays outside the calendar without contracts: a holiday or missing data, not known which.
    const unjudgedEmptyDays: string[] = [];

    for (const underlying of opts.underlyings) {
      const upperUnderlying = underlying.toUpperCase();
      const assetClass = this.detectAssetClass(upperUnderlying);
      const unsupported = this.preflightProviderSupport(
        provider,
        "chain",
        upperUnderlying,
        assetClass,
      );
      if (unsupported) return withRefusals(unsupported, refusals, CHAIN_REFUSED);
      for (const date of dates) {
        let result: Awaited<ReturnType<NonNullable<MarketDataProvider["fetchContractList"]>>>;
        try {
          result = await provider.fetchContractList!({
            underlying: upperUnderlying,
            as_of: date,
            expired: true,
          });
        } catch (error) {
          const mapped = this.mapProviderFailure(
            provider,
            "chain",
            upperUnderlying,
            error,
            assetClass,
          );
          if (mapped) return withRefusals(mapped, refusals, CHAIN_REFUSED);
          throw withEarlierRefusals(error, refusals);
        }

        // An empty answer goes to the store too, which refuses it on a trading day.
        if (result.contracts.length === 0 && !isKnownTradingDay(date)) unjudgedEmptyDays.push(date);

        // Map ContractReference → ContractRow (add underlying, date, compute dte).
        const rows = result.contracts.map((c) => ({
          underlying: upperUnderlying,
          date,
          ticker: c.ticker,
          contract_type: c.contract_type,
          strike: c.strike,
          expiration: c.expiration,
          dte: this.computeDte(date, c.expiration),
          exercise_style: c.exercise_style,
        }));

        await noteRefusal(
          refusals,
          async () => {
            const written = await this.deps.stores.chain.writeChain(upperUnderlying, date, rows);
            totalRows += written.rowCount;
          },
          (refusal) => {
            totalRows += refusal.writtenRows;
          },
        );
      }
    }

    const details = {
      ...listed,
      ...(unjudgedEmptyDays.length > 0 ? { emptyDays: [...new Set(unjudgedEmptyDays)] } : {}),
    };
    return withRefusals(
      {
        status: "ok",
        rowsWritten: totalRows,
        dateRange: { from: opts.from, to: opts.to },
        ...(Object.keys(details).length > 0 ? { details } : {}),
      },
      refusals,
      CHAIN_REFUSED,
    );
  }

  async ingestOpenInterest(opts: IngestOpenInterestOptions): Promise<IngestResult> {
    const provider = this.resolveProvider(opts.provider);

    const caps = provider.capabilities();
    if (!caps.bulkByRoot || typeof provider.fetchOpenInterest !== "function") {
      return {
        status: "unsupported",
        rowsWritten: 0,
        error: `Provider ${provider.name} does not support open-interest ingest (capability.bulkByRoot=${caps.bulkByRoot})`,
      };
    }

    if (opts.dryRun) {
      return { status: "skipped", rowsWritten: 0, details: { reason: "dry_run" } };
    }

    const tickerRegistry = this.deps.stores.quote.tickers;
    let totalRows = 0;
    let minDate: string | undefined;
    let maxDate: string | undefined;

    for (const underlying of opts.underlyings) {
      const upperUnderlying = underlying.toUpperCase();
      let oiRows: Awaited<ReturnType<NonNullable<MarketDataProvider["fetchOpenInterest"]>>>;
      try {
        oiRows = await provider.fetchOpenInterest!({
          underlying: upperUnderlying,
          from: opts.from,
          to: opts.to,
        });
      } catch (error) {
        const mapped = this.mapProviderFailure(provider, "chain", upperUnderlying, error, "option");
        if (mapped) return mapped;
        throw error;
      }

      // Bucket by (resolved underlying, date) — one partition per pair, matching
      // the option_oi_daily/underlying=X/date=Y layout.
      const byPartition = new Map<string, OiDailyRow[]>();
      const resolvedCache = new Map<string, string>();
      for (const row of oiRows) {
        const root = extractRoot(row.ticker);
        let resolved = resolvedCache.get(root);
        if (resolved === undefined) {
          resolved = tickerRegistry.resolve(root);
          resolvedCache.set(root, resolved);
        }
        const key = `${resolved} ${row.date}`;
        let list = byPartition.get(key);
        if (!list) {
          list = [];
          byPartition.set(key, list);
        }
        list.push({
          occ_ticker: row.ticker,
          underlying: resolved,
          date: row.date,
          expiration: row.expiration,
          strike: row.strike,
          right: row.right,
          open_interest: row.open_interest,
          source: provider.name,
        });
      }

      for (const [key, rows] of byPartition) {
        if (rows.length === 0) continue;
        const [resolved, date] = key.split(" ");
        await this.deps.stores.oiDaily.writeOiDaily(resolved, date, rows);
        totalRows += rows.length;
        if (!minDate || date < minDate) minDate = date;
        if (!maxDate || date > maxDate) maxDate = date;
      }
    }

    return {
      status: "ok",
      rowsWritten: totalRows,
      dateRange: minDate ? { from: minDate, to: maxDate! } : { from: opts.from, to: opts.to },
    };
  }

  private enumerateDates(from: string, to: string): string[] {
    const dates: string[] = [];
    const current = new Date(`${from}T12:00:00Z`);
    const end = new Date(`${to}T12:00:00Z`);
    while (current <= end) {
      const y = current.getUTCFullYear();
      const m = String(current.getUTCMonth() + 1).padStart(2, "0");
      const d = String(current.getUTCDate()).padStart(2, "0");
      dates.push(`${y}-${m}-${d}`);
      current.setUTCDate(current.getUTCDate() + 1);
    }
    return dates;
  }

  private computeDte(asOf: string, expiration: string): number {
    const msPerDay = 86_400_000;
    const asOfMs = new Date(`${asOf}T12:00:00Z`).getTime();
    const expMs = new Date(`${expiration}T12:00:00Z`).getTime();
    return Math.max(0, Math.round((expMs - asOfMs) / msPerDay));
  }

  /**
   * Generic flat-file ingest — the LLM is the parser.
   *
   * The caller (typically an LLM that has sniffed the file via run_sql +
   * read_parquet/read_csv and compared columns to describe_database) supplies:
   *   - filePath:    local path to a file DuckDB can read
   *   - datasetType: which store to write to
   *   - selectSql:   a SELECT that produces the store's canonical columns
   *   - partition:   the target (ticker/underlying, date) partition
   *
   * No provider is called — downloads happen beforehand (via the provider's
   * own tools, rclone, or the user pasting a file). The store's writeFromSelect
   * handles mode-routing (Parquet COPY vs DuckDB INSERT) so this dispatch
   * layer stays provider-agnostic and format-agnostic.
   */
  async ingestFlatFile(
    opts: IngestFlatFileOptions & PartitionImportOptions,
  ): Promise<IngestResult> {
    const selectError = validateImportSelect(opts.selectSql);
    if (selectError) {
      return { status: "error", rowsWritten: 0, error: selectError };
    }

    if (opts.dryRun) {
      return { status: "skipped", rowsWritten: 0, details: { reason: "dry_run" } };
    }

    const partitionDate = opts.partition.date;
    if (!partitionDate) {
      return { status: "error", rowsWritten: 0, error: "partition.date is required" };
    }

    try {
      switch (opts.datasetType) {
        case "spot_bars": {
          const ticker = opts.partition.ticker;
          if (!ticker) {
            return {
              status: "error",
              rowsWritten: 0,
              error: "partition.ticker is required for datasetType='spot_bars'",
            };
          }
          if (opts.replaceExisting && !this.deps.stores.spot.supportsReplace) {
            return {
              status: "error",
              rowsWritten: 0,
              error:
                "replacing a stored spot day needs Parquet storage (TRADEBLOCKS_PARQUET=true); nothing was written",
            };
          }
          const { rowCount } = await this.deps.stores.spot.writeFromSelect(
            { ticker: ticker.toUpperCase(), date: partitionDate },
            opts.selectSql,
            { replaceExisting: opts.replaceExisting },
          );
          return {
            status: "ok",
            rowsWritten: rowCount,
            dateRange: { from: partitionDate, to: partitionDate },
          };
        }
        case "option_quotes": {
          const underlying = opts.partition.underlying;
          if (!underlying) {
            return {
              status: "error",
              rowsWritten: 0,
              error: "partition.underlying is required for datasetType='option_quotes'",
            };
          }
          const { rowCount } = await this.deps.stores.quote.writeFromSelect(
            { underlying: underlying.toUpperCase(), date: partitionDate },
            opts.selectSql,
            { replaceExisting: opts.replaceExisting },
          );
          return {
            status: "ok",
            rowsWritten: rowCount,
            dateRange: { from: partitionDate, to: partitionDate },
          };
        }
        case "option_chain": {
          const underlying = opts.partition.underlying;
          if (!underlying) {
            return {
              status: "error",
              rowsWritten: 0,
              error: "partition.underlying is required for datasetType='option_chain'",
            };
          }
          const { rowCount } = await this.deps.stores.chain.writeFromSelect(
            { underlying: underlying.toUpperCase(), date: partitionDate },
            opts.selectSql,
          );
          return {
            status: "ok",
            rowsWritten: rowCount,
            dateRange: { from: partitionDate, to: partitionDate },
          };
        }
        default: {
          const _exhaustive: never = opts.datasetType;
          return {
            status: "error",
            rowsWritten: 0,
            error: `Unknown datasetType: ${String(_exhaustive)}`,
          };
        }
      }
    } catch (err) {
      return {
        status: "error",
        rowsWritten: err instanceof PartitionRefusalError ? err.writtenRows : 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async computeVixContext(opts: ComputeVixContextOptions): Promise<IngestResult> {
    // Pure read-from-cache + compute + write. No provider call.
    try {
      await this.exclusive(() => this.deps.stores.enriched.computeContext(opts.from, opts.to));
    } catch (error) {
      // Reported, not thrown: a refresh whose price downloads all failed on a new
      // installation must still return those errors.
      if (!(error instanceof NoMarketDataError)) throw error;
      return { status: "error", rowsWritten: 0, error: error.message };
    }
    return {
      status: "ok",
      rowsWritten: 0,
      dateRange: { from: opts.from, to: opts.to },
    };
  }

  refresh(opts: RefreshOptions): Promise<RefreshResult> {
    return this.withRecompute((affected) => this.refreshSession(opts, affected));
  }

  private async refreshSession(
    opts: RefreshOptions,
    affected: AffectedByTicker,
  ): Promise<RefreshResult> {
    if (opts.provenance) {
      return runCanonicalProvenanceRefresh(this, this.deps, {
        ...opts,
        provenance: opts.provenance,
      });
    }
    // Short-circuit non-trading days. Provider behavior on weekends is
    // inconsistent — Saturday returns nothing (good), Sunday returns the
    // prior trading day's chain plus zero-priced quote rows (junk that
    // pollutes the parquet store). Refuse to write anything when the date
    // isn't a US trading day. See isKnownNonTradingDay() for scope.
    if (isKnownNonTradingDay(opts.asOf)) {
      return {
        status: "skipped",
        perOperation: { spot: [], chain: [], quotes: [], openInterest: [], vixContext: null },
        coverage: {},
        errors: [],
      };
    }

    const VIX_FAMILY = new Set(["VIX", "VIX9D", "VIX3M", "VXN"]);
    const computeCtxFlag = opts.computeVixContext ?? true;
    const errors: string[] = [];

    // Step 1 — spot ingest per ticker (asOf = from = to).
    // Always request minute-resolution bars: downstream option-quote enrichment
    // needs the per-minute underlying price to compute greeks and to align
    // quote rows. A daily bar (single row at implicit 09:30) leaves every
    // minute after 09:30 without an underlying-price lookup and trips the
    // coverage_gap guard for the whole partition.
    const spotResults: IngestResult[] = [];
    for (const ticker of opts.spotTickers) {
      const rawResult = await this.writeBarsAndEnrich(
        {
          tickers: [ticker],
          from: opts.asOf,
          to: opts.asOf,
          timespan: "1m",
          provider: opts.provider,
        },
        affected,
      );
      const fallbackResult = await this.applyCoverageFallback("spot", ticker, opts.asOf, rawResult);
      const result = await this.enforceSpotRefreshCompleteness(ticker, opts.asOf, fallbackResult);
      spotResults.push(result);
      if (result.status === "error") errors.push(`spot ${ticker}: ${result.error}`);
    }

    // Step 2 — chain ingest per underlying
    const chainResults: IngestResult[] = [];
    for (const underlying of opts.chainUnderlyings ?? []) {
      const rawResult = await this.ingestChain({
        underlyings: [underlying],
        from: opts.asOf,
        to: opts.asOf,
        provider: opts.provider,
      });
      const result = await this.applyCoverageFallback("chain", underlying, opts.asOf, rawResult);
      chainResults.push(result);
      if (result.status === "error") errors.push(`chain ${underlying}: ${result.error}`);
    }

    // Step 3 — quote ingest (single batch — provider handles the list)
    const quoteResults: IngestResult[] = [];
    if (opts.quoteTickers && opts.quoteTickers.length > 0) {
      const result = await this.ingestQuotes({
        tickers: opts.quoteTickers,
        from: opts.asOf,
        to: opts.asOf,
        provider: opts.provider,
      });
      quoteResults.push(result);
      if (result.status === "error") errors.push(`quotes: ${result.error}`);
    }
    if (opts.quoteUnderlyings && opts.quoteUnderlyings.length > 0) {
      const result = await this.ingestQuotes({
        underlyings: opts.quoteUnderlyings,
        from: opts.asOf,
        to: opts.asOf,
        provider: opts.provider,
        onProgress: opts.onProgress,
      });
      quoteResults.push(result);
      if (result.status === "error") errors.push(`quotes (underlyings): ${result.error}`);
    }

    // Step 3b — open interest (opt-in only). Daily-granularity option OI lands
    // in its own store; it does NOT run unless the caller explicitly supplies
    // openInterestUnderlyings — no silent default that would write OI on every
    // refresh.
    const openInterestResults: IngestResult[] = [];
    if (opts.openInterestUnderlyings && opts.openInterestUnderlyings.length > 0) {
      const result = await this.ingestOpenInterest({
        underlyings: opts.openInterestUnderlyings,
        from: opts.asOf,
        to: opts.asOf,
        provider: opts.provider,
      });
      openInterestResults.push(result);
      if (result.status === "error") errors.push(`open interest: ${result.error}`);
    }

    // Step 4 — VIX context (only if flag AND any VIX-family ticker in spot list)
    let vixContext: IngestResult | null = null;
    const hasVixFamily = opts.spotTickers.some((t) => VIX_FAMILY.has(t.toUpperCase()));
    if (computeCtxFlag && hasVixFamily) {
      vixContext = await this.computeVixContext({ from: opts.asOf, to: opts.asOf });
      if (vixContext.status === "error") errors.push(`vix context: ${vixContext.error}`);
    }

    // Coverage report — shallow summary per ticker
    const coverage: Record<
      string,
      { totalDates: number; dateRange?: { from: string; to: string } }
    > = {};
    for (const ticker of opts.spotTickers) {
      try {
        const cov = await this.deps.stores.spot.getCoverage(
          ticker.toUpperCase(),
          opts.asOf,
          opts.asOf,
        );
        coverage[ticker] = {
          totalDates: cov.totalDates,
          dateRange:
            cov.earliest && cov.latest ? { from: cov.earliest, to: cov.latest } : undefined,
        };
      } catch {
        coverage[ticker] = { totalDates: 0 };
      }
    }

    // Aggregate per-operation `skipped` entries so callers don't have to
    // traverse perOperation themselves. A "partial" status is contagious:
    // any operation returning partial flips refresh to partial too.
    const aggregateSkipped: IngestSkippedBatch[] = [];
    const collect = (r: IngestResult | null): void => {
      if (r?.skipped && r.skipped.length > 0) aggregateSkipped.push(...r.skipped);
    };
    for (const r of spotResults) collect(r);
    for (const r of chainResults) collect(r);
    for (const r of quoteResults) collect(r);
    for (const r of openInterestResults) collect(r);
    collect(vixContext);

    let status: IngestStatus;
    if (errors.length > 0) status = "error";
    else if (aggregateSkipped.length > 0) status = "partial";
    else status = "ok";

    return {
      status,
      perOperation: {
        spot: spotResults,
        chain: chainResults,
        quotes: quoteResults,
        openInterest: openInterestResults,
        vixContext,
      },
      coverage,
      errors,
      ...(aggregateSkipped.length > 0 ? { skipped: aggregateSkipped } : {}),
    };
  }
}
