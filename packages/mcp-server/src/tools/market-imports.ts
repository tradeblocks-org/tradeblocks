/**
 * Market Import Tools
 *
 * MCP tools for importing market data into the spot dataset via SpotStore.
 * Daily and date_context outputs are derived from EnrichedStore.compute() and
 * computeContext() — there is no `target_table` branching at the tool surface;
 * the import always writes to spot, then derives downstream tables.
 *
 * Tools registered:
 *   - import_market_csv    — Import minute bars from CSV → SpotStore.writeBars
 *   - import_from_database — Import minute bars from external DuckDB → SpotStore.writeBars
 *
 * RW lifecycle (preserved exactly — DuckDB requires the upgrade for write):
 *   await upgradeToReadWrite(baseDir);
 *   try { ...store writes + enrichment... }
 *   finally { await downgradeToReadOnly(baseDir); }
 *
 * Around SpotStore.writeBars() the handler snapshots the ticker's daily OHLC
 * for the imported span. If any session changed, was added or disappeared,
 * enrichment is recomputed from the earliest such session through the
 * ticker's latest session (later sessions depend on it through prior-close,
 * rolling and recursive fields). Otherwise the imported span itself is
 * recomputed. For the VIX family (VIX, VIX9D, VIX3M) the cross-ticker
 * context is recomputed over the same window. The result reports the exact
 * recomputed range plus the changed/added session dates.
 */

import { z } from "zod";
import * as path from "path";
import * as os from "os";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getConnection, upgradeToReadWrite, downgradeToReadOnly } from "../db/connection.ts";
import { createToolOutput } from "../utils/output-formatter.ts";
import { parseCsvToBars, parseDatabaseRowsToBars } from "../utils/market-importer.ts";
import { normalizeTicker } from "../utils/ticker.ts";
import type { MarketStores } from "../market/stores/index.ts";
import { NoMarketDataError } from "../market/stores/spot-store.ts";
import type { BarRow } from "../market/stores/types.ts";
import {
  diffDailyOhlc,
  recomputeEnrichmentRange,
  snapshotDailyOhlc,
  tickerSpotSpan,
  type RecomputedRange,
} from "../utils/enrichment-recompute.ts";
import { describeRefusals, noteRefusal } from "../db/parquet-writer.ts";

/**
 * Group an array of BarRow values by their `date` field, preserving insertion
 * order so `[...byDate.keys()][0]` / `[...byDate.keys()].pop()` yield the min /
 * max dates when the input is sorted.
 */
function groupBarsByDate(bars: BarRow[]): Map<string, BarRow[]> {
  const byDate = new Map<string, BarRow[]>();
  for (const bar of bars) {
    const arr = byDate.get(bar.date);
    if (arr) arr.push(bar);
    else byDate.set(bar.date, [bar]);
  }
  return byDate;
}

export interface ImportEnrichmentReport {
  /** Exact inclusive session windows whose enrichment was recomputed. */
  recomputed: RecomputedRange[];
  /** First calendar date of OHLCV read as indicator warmup. */
  lookbackFrom: string;
  /** Existing sessions whose daily OHLC changed in this import. */
  changedDates: string[];
  /** Sessions that had no daily bar before this import. */
  addedDates: string[];
  /** Sessions whose daily bar disappeared in this import. */
  removedDates: string[];
  contextComputed: boolean;
}

/**
 * Write per-date bars, then recompute enrichment for every session the write
 * can have affected.
 *
 * Loud failure: if compute() throws, the caller surfaces an error response
 * (so the user knows the spot write succeeded but the enrichment did not).
 *
 * A day whose stored bars the store keeps (`StoredDataKeptError`) does not stop
 * the later days. Enrichment is recomputed for the days that were saved.
 *
 * @returns rows written, the enrichment report (null when skip=true or nothing
 *          was saved) and the refused days.
 */
async function writeBarsAndEnrich(
  stores: MarketStores,
  ticker: string,
  byDate: Map<string, BarRow[]>,
  minDate: string,
  maxDate: string,
  skip: boolean,
): Promise<{
  rowsWritten: number;
  enrichment: ImportEnrichmentReport | null;
  refusals: string[];
}> {
  const before = skip
    ? null
    : await snapshotDailyOhlc(stores, ticker, minDate, maxDate).catch((error: unknown) => {
        // The first import into an empty folder: every session is new.
        if (error instanceof NoMarketDataError) return new Map<string, never>();
        throw error;
      });

  let rowsWritten = 0;
  const refusals: string[] = [];
  const saved: string[] = [];
  for (const [date, dayBars] of byDate) {
    const refused = await noteRefusal(refusals, () => stores.spot.writeBars(ticker, date, dayBars));
    if (refused > 0) continue;
    saved.push(date);
    rowsWritten += dayBars.length;
  }
  if (!before || saved.length === 0) return { rowsWritten, enrichment: null, refusals };
  saved.sort();

  try {
    const after = await snapshotDailyOhlc(stores, ticker, minDate, maxDate);
    const { changedDates, addedDates, removedDates } = diffDailyOhlc(before, after);
    const affected = [...changedDates, ...addedDates, ...removedDates].sort();

    let from = saved[0];
    let to = saved[saved.length - 1];
    if (affected.length > 0) {
      // Later sessions depend on the earliest affected one (prior close,
      // rolling windows, recursive smoothing), so run through the latest
      // stored session, not just the end of the imported span.
      from = affected[0];
      const span = await tickerSpotSpan(stores, ticker);
      if (span && span.latest > to) to = span.latest;
    }
    const { range, lookbackFrom, contextComputed } = await recomputeEnrichmentRange(
      stores,
      ticker,
      from,
      to,
    );
    return {
      rowsWritten,
      refusals,
      enrichment: {
        recomputed: [range],
        lookbackFrom,
        changedDates,
        addedDates,
        removedDates,
        contextComputed,
      },
    };
  } catch (error) {
    if (refusals.length === 0) throw error;
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; also refused: ` +
        describeRefusals(refusals),
      { cause: error },
    );
  }
}

/** Result of an import run: an error naming the refused days when there are any. */
function importOutput(
  ticker: string,
  dateCount: number,
  dateRange: { from: string; to: string },
  result: Awaited<ReturnType<typeof writeBarsAndEnrich>>,
) {
  const { rowsWritten, enrichment, refusals } = result;
  const summary =
    `Imported ${rowsWritten} rows for ${ticker} across ${dateCount - refusals.length} dates` +
    (rowsWritten > 0 ? describeEnrichment(enrichment) : "");
  const data = { ticker, rowsWritten, dateRange, enrichment, dryRun: false };
  if (refusals.length === 0) return createToolOutput(summary, data);
  return {
    ...createToolOutput(
      `Import incomplete: ${refusals.length} of ${dateCount} dates refused. ${summary}. ` +
        describeRefusals(refusals),
      { ...data, refusals },
    ),
    isError: true,
  };
}

function describeEnrichment(enrichment: ImportEnrichmentReport | null): string {
  if (!enrichment)
    return " (enrichment skipped; run enrich_market_data to populate derived fields)";
  const ranges = enrichment.recomputed.map((r) => `${r.from} → ${r.to}`).join(", ");
  const changes =
    `${enrichment.changedDates.length} changed, ${enrichment.addedDates.length} new` +
    (enrichment.removedDates.length > 0 ? `, ${enrichment.removedDates.length} removed` : "") +
    " sessions";
  return (
    ` + recomputed enrichment ${ranges} (${changes}; indicator warmup from ${enrichment.lookbackFrom})` +
    (enrichment.contextComputed ? " (incl. VIX context)" : "")
  );
}

/**
 * Register market import MCP tools on the given server.
 *
 * @param server  - McpServer instance to register tools on
 * @param baseDir - Base data directory (passed to connection helpers)
 * @param stores  - MarketStores bundle (used for spot writes and auto-enrichment)
 */
export function registerMarketImportTools(
  server: McpServer,
  baseDir: string,
  stores: MarketStores,
): void {
  // ---------------------------------------------------------------------------
  // Tool: import_market_csv — write spot bars and auto-derive enrichment
  // ---------------------------------------------------------------------------
  server.registerTool(
    "import_market_csv",
    {
      description:
        "Import minute bars from a CSV file into the spot dataset via SpotStore.writeBars. " +
        "Daily / date_context outputs are derived automatically by EnrichedStore.compute() " +
        "(disable with skip_enrichment=true). VIX/VIX9D/VIX3M imports also refresh the " +
        "cross-ticker date_context via EnrichedStore.computeContext(). " +
        "Required column_mapping fields: date (or unix time), time (auto-extracted from a " +
        "Unix timestamp date column when the CSV has only one timestamp column), open, high, " +
        "low, close. Use ~ for home directory in file_path.",
      inputSchema: z.object({
        file_path: z
          .string()
          .describe("Absolute path to the CSV file. May use ~ for home directory."),
        ticker: z
          .string()
          .describe(
            "Ticker symbol to assign to imported rows (e.g., 'SPX', 'QQQ'). Normalized to uppercase.",
          ),
        column_mapping: z
          .record(z.string(), z.string())
          .describe(
            "Maps CSV column names (keys) to schema column names (values). " +
              "Required: date (or unix time), open, high, low, close. " +
              "Time auto-extracted from the date column when it carries a Unix timestamp.",
          ),
        dry_run: z
          .boolean()
          .default(false)
          .describe("If true, validates and previews import without writing any data."),
        skip_enrichment: z
          .boolean()
          .default(false)
          .describe(
            "If true, skips EnrichedStore.compute() (and computeContext for VIX-family) " +
              "after the spot write. Re-run enrich_market_data later to populate derived fields.",
          ),
      }),
    },
    async ({ file_path, ticker, column_mapping, dry_run, skip_enrichment }) => {
      // Path normalization: expand `~` and resolve to absolute form before
      // handing to the CSV parser. Keeps untrusted relative inputs out of
      // the working-directory namespace.
      let resolvedPath = file_path;
      if (resolvedPath.startsWith("~")) {
        resolvedPath = path.join(os.homedir(), resolvedPath.slice(1));
      }
      resolvedPath = path.resolve(resolvedPath);

      const normalizedTicker = normalizeTicker(ticker) ?? ticker.toUpperCase();

      await upgradeToReadWrite(baseDir);
      try {
        // 1) Parse CSV into BarRow[] (utility handles fail-clean validation +
        //    Unix-timestamp date/time auto-extraction + numeric coercion).
        const bars = await parseCsvToBars(resolvedPath, normalizedTicker, column_mapping);

        if (bars.length === 0) {
          throw new Error(
            `After applying column mapping, 0 valid rows remain from CSV file "${resolvedPath}"`,
          );
        }

        const byDate = groupBarsByDate(bars);
        const dates = [...byDate.keys()].sort();
        const minDate = dates[0];
        const maxDate = dates[dates.length - 1];

        if (dry_run) {
          return createToolOutput(
            `[DRY RUN] Would import ${bars.length} bars for ${normalizedTicker} ` +
              `across ${dates.length} dates — no data written`,
            {
              ticker: normalizedTicker,
              inputRowCount: bars.length,
              dryRun: true,
              dateRange: { from: minDate, to: maxDate },
            },
          );
        }

        // 2) Per-date writeBars (SpotStore is per-(ticker, date) partitioned),
        //    then recompute enrichment for every affected session.
        const result = await writeBarsAndEnrich(
          stores,
          normalizedTicker,
          byDate,
          minDate,
          maxDate,
          skip_enrichment,
        );

        return importOutput(normalizedTicker, dates.length, { from: minDate, to: maxDate }, result);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error importing market CSV: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      } finally {
        await downgradeToReadOnly(baseDir);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Tool: import_from_database — write spot bars from external DuckDB query
  // ---------------------------------------------------------------------------
  server.registerTool(
    "import_from_database",
    {
      description:
        "Import minute bars from an external DuckDB database into the spot dataset via " +
        "SpotStore.writeBars. The external database is ATTACHed read-only with alias " +
        "'ext_import_source'. Your query must reference tables using this alias, e.g.: " +
        "SELECT trade_date, trade_time, open, high, low, close FROM ext_import_source.spx_bars. " +
        "Auto-runs EnrichedStore.compute() after import (disable with skip_enrichment=true). " +
        "VIX-family tickers also trigger EnrichedStore.computeContext().",
      inputSchema: z.object({
        db_path: z
          .string()
          .describe("Absolute path to the external DuckDB file. May use ~ for home directory."),
        query: z
          .string()
          .describe(
            "DuckDB SELECT query to execute against the external database. " +
              "Must reference tables with the alias 'ext_import_source'.",
          ),
        ticker: z
          .string()
          .describe(
            "Ticker symbol to assign to imported rows (e.g., 'SPX', 'QQQ'). Normalized to uppercase.",
          ),
        column_mapping: z
          .record(z.string(), z.string())
          .describe(
            "Maps query column names (keys) to schema column names (values). " +
              "Required: date (or unix time), open, high, low, close. " +
              "Time auto-extracted from the date column when it carries a Unix timestamp.",
          ),
        dry_run: z
          .boolean()
          .default(false)
          .describe("If true, validates and previews import without writing any data."),
        skip_enrichment: z
          .boolean()
          .default(false)
          .describe("If true, skips automatic enrichment after import."),
      }),
    },
    async ({ db_path, query, ticker, column_mapping, dry_run, skip_enrichment }) => {
      // Path normalization: expand `~` and resolve to absolute form before
      // handing to DuckDB ATTACH. Keeps untrusted relative inputs out of
      // the working-directory namespace.
      let resolvedDbPath = db_path;
      if (resolvedDbPath.startsWith("~")) {
        resolvedDbPath = path.join(os.homedir(), resolvedDbPath.slice(1));
      }
      resolvedDbPath = path.resolve(resolvedDbPath);

      const normalizedTicker = normalizeTicker(ticker) ?? ticker.toUpperCase();
      const EXT_ALIAS = "ext_import_source";

      await upgradeToReadWrite(baseDir);
      try {
        // 1) ATTACH the external DB on the analytics conn so the user's query
        //    can reference `ext_import_source.<table>`. The fixed alias
        //    keeps caller queries portable across imports.
        const conn = await getConnection(baseDir);
        const escapedDbPath = resolvedDbPath.replace(/'/g, "''");
        await conn.run(`ATTACH '${escapedDbPath}' AS ${EXT_ALIAS} (READ_ONLY)`);

        let bars: BarRow[];
        try {
          const result = await conn.runAndReadAll(query);
          const colNames = result.columnNames();
          const rows = result.getRows();
          const rawRows: Record<string, string>[] = rows.map((row) => {
            const obj: Record<string, string> = {};
            colNames.forEach((name, idx) => {
              const val = row[idx];
              obj[name] = val === null || val === undefined ? "" : String(val);
            });
            return obj;
          });
          bars = parseDatabaseRowsToBars(rawRows, normalizedTicker, column_mapping);
        } finally {
          // Always DETACH regardless of success — non-fatal if the ATTACH never
          // succeeded (e.g. invalid db_path) so the original error surfaces.
          try {
            await conn.run(`DETACH ${EXT_ALIAS}`);
          } catch {
            /* best-effort */
          }
        }

        if (bars.length === 0) {
          throw new Error(
            `After applying column mapping, 0 valid rows remain from query against "${resolvedDbPath}"`,
          );
        }

        const byDate = groupBarsByDate(bars);
        const dates = [...byDate.keys()].sort();
        const minDate = dates[0];
        const maxDate = dates[dates.length - 1];

        if (dry_run) {
          return createToolOutput(
            `[DRY RUN] Would import ${bars.length} bars for ${normalizedTicker} ` +
              `across ${dates.length} dates — no data written`,
            {
              ticker: normalizedTicker,
              inputRowCount: bars.length,
              dryRun: true,
              dateRange: { from: minDate, to: maxDate },
            },
          );
        }

        const result = await writeBarsAndEnrich(
          stores,
          normalizedTicker,
          byDate,
          minDate,
          maxDate,
          skip_enrichment,
        );

        return importOutput(normalizedTicker, dates.length, { from: minDate, to: maxDate }, result);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error importing from database: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      } finally {
        await downgradeToReadOnly(baseDir);
      }
    },
  );
}
