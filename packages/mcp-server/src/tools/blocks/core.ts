/**
 * Core Block Tools
 *
 * Basic block operations: list_blocks, get_block_info, get_statistics, get_reporting_log_stats
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadBlock, listBlocks, loadReportingLog } from "../../utils/block-loader.ts";
import { applyAccountFilter } from "../reports/slippage-helpers.ts";
import { resolveStartingCapital } from "../../utils/starting-capital.ts";
import {
  createToolOutput,
  formatCurrency,
  formatPercent,
  formatRatio,
} from "../../utils/output-formatter.ts";
import {
  PortfolioStatsCalculator,
  calculateDailyExposure,
  formatDateKey,
  rebuildEquityCurve,
  getNetPl,
  dailyNetPlByCloseDate,
  plWithoutBestDays,
  positiveYears,
  summarizeCapitalBasis,
} from "@tradeblocks/lib";
import type { Trade, DailyLogEntry, PeakExposure, EquityCurvePoint } from "@tradeblocks/lib";
import { resolveTradeTicker } from "../../utils/ticker.ts";
import {
  filterByStrategy,
  filterByRealizationDateRange,
  filterDailyLogsByDateRange,
  filterRealizedBefore,
} from "../shared/filters.ts";
import { withSyncedBlock, withFullSync } from "../middleware/sync-middleware.ts";
import { capitalBasisSchema, resolveCapitalBasis } from "../shared/capital-basis.ts";

function rebuildMissingFundsEquity(trades: Trade[], initialCapital: number): Trade[] {
  const rebuilt = rebuildEquityCurve(trades, { initialCapital, useNetPl: true });
  if (rebuilt.every((trade) => trade.dateClosed)) return rebuilt;
  // The shared rebuild leaves open rows untouched; their placeholder 0 must not
  // become a fictitious pre-trade balance when statistics include an open row.
  return rebuilt.map((trade) =>
    trade.dateClosed ? trade : { ...trade, fundsAtClose: initialCapital + getNetPl(trade) },
  );
}

export function rebuildSubsetEquity(
  trades: Trade[],
  allTrades: Trade[],
  dailyLogs?: DailyLogEntry[],
): Trade[] {
  const tradeCapital = resolveStartingCapital(allTrades);
  const dailyCapital =
    tradeCapital.source === "observed_trade_funds" && dailyLogs?.length
      ? PortfolioStatsCalculator.calculateInitialCapital(allTrades, dailyLogs)
      : undefined;
  const initialCapital =
    tradeCapital.source === "assumed_default"
      ? tradeCapital.amount
      : dailyCapital !== undefined && Number.isFinite(dailyCapital) && dailyCapital > 0
        ? dailyCapital
        : tradeCapital.amount;
  return tradeCapital.source === "assumed_default"
    ? rebuildMissingFundsEquity(trades, initialCapital)
    : rebuildEquityCurve(trades, { initialCapital, useNetPl: true });
}

/**
 * Calculate peak daily exposure using the shared sweep-line algorithm.
 * Wraps the centralized calculateDailyExposure function.
 */
export function calculatePeakExposure(
  trades: Trade[],
  initialCapital: number,
): {
  peakByDollars: PeakExposure | null;
  peakByPercent: PeakExposure | null;
} {
  // Build equity curve from trades - P&L is realized on close date
  const closedTrades = trades.filter((t) => t.dateClosed);
  const sortedByClose = [...closedTrades].sort(
    (a, b) => new Date(a.dateClosed!).getTime() - new Date(b.dateClosed!).getTime(),
  );

  const equityCurve: EquityCurvePoint[] = [];
  let runningEquity = initialCapital;

  for (const trade of sortedByClose) {
    runningEquity += getNetPl(trade);
    equityCurve.push({
      date: formatDateKey(trade.dateClosed!),
      equity: runningEquity,
    });
  }

  // Use shared calculation
  const result = calculateDailyExposure(trades, equityCurve);
  return {
    peakByDollars: result.peakDailyExposure,
    peakByPercent: result.peakDailyExposurePercent,
  };
}

/**
 * Register core block tools
 */
export function registerCoreBlockTools(server: McpServer, baseDir: string): void {
  // Tool 1: list_blocks (formerly list_backtests)
  server.registerTool(
    "list_blocks",
    {
      description:
        "START HERE: List all available portfolio blocks. Returns blockId values needed for all other tools (get_statistics, get_block_info, get_performance_charts, etc.). Each block contains trade history, optional daily logs, and optional reporting logs (actual trade execution data).",
      inputSchema: z.object({
        sortBy: z
          .enum(["name", "tradeCount", "netPl", "dateRange"])
          .default("name")
          .describe("Sort results by field (default: name)"),
        sortOrder: z.enum(["asc", "desc"]).default("asc").describe("Sort direction (default: asc)"),
        containsStrategy: z
          .string()
          .optional()
          .describe("Filter to blocks containing this strategy name (case-insensitive)"),
        minTrades: z
          .number()
          .min(1)
          .optional()
          .describe("Filter to blocks with at least this many trades"),
        hasDailyLog: z
          .boolean()
          .optional()
          .describe("Filter to blocks with (true) or without (false) daily log data"),
        hasReportingLog: z
          .boolean()
          .optional()
          .describe(
            "Filter to blocks with (true) or without (false) reporting log data (actual trade execution)",
          ),
        limit: z
          .number()
          .min(1)
          .max(100)
          .optional()
          .describe("Limit number of results returned (default: all)"),
      }),
    },
    withFullSync(
      baseDir,
      async (
        { sortBy, sortOrder, containsStrategy, minTrades, hasDailyLog, hasReportingLog, limit },
        { blockSyncResult: syncResult },
      ) => {
        try {
          let blocks = await listBlocks(baseDir);

          // Apply filters
          if (containsStrategy) {
            const strategyLower = containsStrategy.toLowerCase();
            blocks = blocks.filter((b) =>
              b.strategies.some((s) => s.toLowerCase().includes(strategyLower)),
            );
          }
          if (minTrades !== undefined) {
            blocks = blocks.filter((b) => b.tradeCount >= minTrades);
          }
          if (hasDailyLog !== undefined) {
            blocks = blocks.filter((b) => b.hasDailyLog === hasDailyLog);
          }
          if (hasReportingLog !== undefined) {
            blocks = blocks.filter((b) => b.hasReportingLog === hasReportingLog);
          }

          // Sort blocks based on parameters
          const multiplier = sortOrder === "asc" ? 1 : -1;
          blocks = [...blocks].sort((a, b) => {
            switch (sortBy) {
              case "tradeCount":
                return (a.tradeCount - b.tradeCount) * multiplier;
              case "netPl":
                return ((a.netPl ?? 0) - (b.netPl ?? 0)) * multiplier;
              case "dateRange":
                return (a.dateRange.end ?? "").localeCompare(b.dateRange.end ?? "") * multiplier;
              case "name":
              default:
                return a.name.localeCompare(b.name) * multiplier;
            }
          });

          // Apply limit
          const totalBeforeLimit = blocks.length;
          if (limit !== undefined && limit < blocks.length) {
            blocks = blocks.slice(0, limit);
          }

          // Brief summary for user display
          const blocksWithReporting = blocks.filter((b) => b.hasReportingLog).length;
          const summary = `Found ${blocks.length} block(s)${totalBeforeLimit > blocks.length ? ` (showing ${blocks.length} of ${totalBeforeLimit})` : ""}${blocksWithReporting > 0 ? `, ${blocksWithReporting} with reporting logs` : ""}`;

          // Collect sync errors
          const syncErrors = [...syncResult.errors];

          // Build structured data for Claude reasoning
          const structuredData = {
            options: {
              sortBy,
              sortOrder,
              containsStrategy: containsStrategy ?? null,
              minTrades: minTrades ?? null,
              hasDailyLog: hasDailyLog ?? null,
              hasReportingLog: hasReportingLog ?? null,
              limit: limit ?? null,
            },
            totalMatching: totalBeforeLimit,
            blocks: blocks.map((b) => ({
              id: b.blockId,
              name: b.name,
              tradeCount: b.tradeCount,
              dateRange: b.dateRange,
              strategies: b.strategies,
              totalPl: b.totalPl,
              netPl: b.netPl,
              hasDailyLog: b.hasDailyLog,
              hasReportingLog: b.hasReportingLog,
              reportingLog: b.reportingLog ?? null,
            })),
            count: blocks.length,
            // Add sync info (informational for Claude)
            syncInfo: {
              blocksProcessed: syncResult.blocksProcessed,
              blocksSynced: syncResult.blocksSynced,
              blocksUnchanged: syncResult.blocksUnchanged,
              blocksDeleted: syncResult.blocksDeleted,
            },
            // Add sync errors if any occurred
            ...(syncErrors.length > 0 ? { syncErrors } : {}),
          };

          return createToolOutput(summary, structuredData);
        } catch (error) {
          return {
            content: [
              {
                type: "text",
                text: `Error listing blocks: ${(error as Error).message}`,
              },
            ],
            isError: true,
          };
        }
      },
    ),
  );

  // Tool 2: get_block_info
  server.registerTool(
    "get_block_info",
    {
      description:
        "Get detailed metadata for a block including available strategies, date range, and daily log status. Use blockId from list_blocks.",
      inputSchema: z.object({
        blockId: z.string().describe("Block ID from list_blocks (e.g., 'main-port')"),
      }),
    },
    withSyncedBlock(baseDir, async ({ blockId }) => {
      try {
        const block = await loadBlock(baseDir, blockId);
        const trades = block.trades;
        const dailyLogs = block.dailyLogs;

        const strategies = Array.from(new Set(trades.map((t) => t.strategy))).sort();
        const openDays = trades.map((t) => formatDateKey(t.dateOpened)).sort();
        const dateRange = {
          start: openDays[0] ?? null,
          end: openDays.at(-1) ?? null,
        };

        // Brief summary for user display
        const summary = `Block: ${blockId} | ${trades.length} trades | ${strategies.length} strategies | Daily log: ${dailyLogs?.length ? "Yes" : "No"}`;

        // Build structured data for Claude reasoning
        const structuredData = {
          blockId,
          tradeCount: trades.length,
          dailyLogCount: dailyLogs?.length ?? 0,
          strategies,
          dateRange,
        };

        return createToolOutput(summary, structuredData);
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error loading block: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    }),
  );

  // Tool 2b: get_reporting_log_stats
  server.registerTool(
    "get_reporting_log_stats",
    {
      description:
        "Get detailed statistics about actual trade execution from reporting log. Returns per-strategy (and per-account when Account is present) breakdown with trade counts, win rates, P&L, and contract counts. Use blockId from list_blocks. Returns null if no reporting log exists for the block.",
      inputSchema: z.object({
        blockId: z.string().describe("Block ID from list_blocks"),
        account: z
          .string()
          .optional()
          .describe("Optional Account filter (case-insensitive) to scope reporting stats"),
      }),
    },
    withSyncedBlock(baseDir, async ({ blockId, account }) => {
      try {
        let trades;
        try {
          trades = await loadReportingLog(baseDir, blockId);
        } catch {
          return {
            content: [
              {
                type: "text",
                text: `No reporting log found for block: ${blockId}. Use list_blocks with hasReportingLog filter to find blocks with reporting data.`,
              },
            ],
          };
        }

        trades = applyAccountFilter(trades, account);

        if (trades.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: account
                  ? `No reporting log trades found for account "${account}" in block: ${blockId}.`
                  : `Reporting log exists but contains no valid trades for block: ${blockId}.`,
              },
            ],
          };
        }

        // Compute stats from loaded trades
        const strategyTrades = new Map<string, typeof trades>();
        for (const trade of trades) {
          const key = trade.strategy.trim();
          if (!strategyTrades.has(key)) strategyTrades.set(key, []);
          strategyTrades.get(key)!.push(trade);
        }

        const byStrategy: Record<
          string,
          {
            tradeCount: number;
            winRate: number;
            totalPL: number;
            avgPL: number;
            contractCount: number;
          }
        > = {};

        for (const [strategy, strategyTradeList] of strategyTrades) {
          const tradeCount = strategyTradeList.length;
          const winningTrades = strategyTradeList.filter((t) => t.pl > 0).length;
          const winRate = tradeCount > 0 ? winningTrades / tradeCount : 0;
          const totalPL = strategyTradeList.reduce((sum, t) => sum + t.pl, 0);
          const avgPL = tradeCount > 0 ? totalPL / tradeCount : 0;
          const contractCount = strategyTradeList.reduce((sum, t) => sum + t.numContracts, 0);
          byStrategy[strategy] = { tradeCount, winRate, totalPL, avgPL, contractCount };
        }

        const totalPL = trades.reduce((sum, t) => sum + t.pl, 0);
        const openDays = trades.map((t) => formatDateKey(t.dateOpened)).sort();
        const dateRange = { start: openDays[0], end: openDays[openDays.length - 1] };
        const strategies = Array.from(strategyTrades.keys()).sort();

        // Optional per-account breakdown when Account column is populated
        const accountTrades = new Map<string, typeof trades>();
        for (const trade of trades) {
          if (trade.account) {
            const key = trade.account.trim();
            if (!accountTrades.has(key)) accountTrades.set(key, []);
            accountTrades.get(key)!.push(trade);
          }
        }
        const accounts = Array.from(accountTrades.keys()).sort();
        const byAccount: Record<
          string,
          {
            tradeCount: number;
            winRate: number;
            totalPL: number;
            avgPL: number;
            contractCount: number;
            strategies: string[];
          }
        > = {};
        for (const [acct, acctTradeList] of accountTrades) {
          const tradeCount = acctTradeList.length;
          const winningTrades = acctTradeList.filter((t) => t.pl > 0).length;
          const winRate = tradeCount > 0 ? winningTrades / tradeCount : 0;
          const acctTotalPL = acctTradeList.reduce((sum, t) => sum + t.pl, 0);
          const avgPL = tradeCount > 0 ? acctTotalPL / tradeCount : 0;
          const contractCount = acctTradeList.reduce((sum, t) => sum + t.numContracts, 0);
          const acctStrategies = Array.from(
            new Set(acctTradeList.map((t) => t.strategy.trim())),
          ).sort();
          byAccount[acct] = {
            tradeCount,
            winRate,
            totalPL: acctTotalPL,
            avgPL,
            contractCount,
            strategies: acctStrategies,
          };
        }

        // Brief summary for user display
        const summary = `Reporting Log: ${blockId}${account ? ` (account=${account})` : ""} | ${trades.length} trades | ${strategies.length} strategies | Total P&L: ${formatCurrency(totalPL)}`;

        // Build structured data for Claude reasoning
        const structuredData = {
          blockId,
          ...(account ? { account } : {}),
          totalTrades: trades.length,
          invalidTrades: 0,
          totalPL,
          dateRange,
          strategyCount: strategies.length,
          strategies,
          byStrategy,
          ...(accounts.length > 0 ? { accounts, byAccount } : {}),
          calculatedAt: new Date().toISOString(),
          stale: false,
        };

        return createToolOutput(summary, structuredData);
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error loading reporting log stats: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    }),
  );

  // Tool 3: get_statistics
  server.registerTool(
    "get_statistics",
    {
      description:
        "Get comprehensive portfolio statistics with explicit P/L and Sharpe methodology. Option Omega P/L is already net of fees. Sharpe defaults to historical FRED DTB3 rates; optionally provide a fixed annual rate. Use blockId from list_blocks. Optionally filter by strategy, ticker, or date range.",
      inputSchema: z.object({
        blockId: z.string().describe("Block ID from list_blocks (e.g., 'main-port')"),
        strategy: z.string().optional().describe("Filter by strategy name (case-insensitive)"),
        tickerFilter: z
          .string()
          .optional()
          .describe("Filter trades by underlying ticker symbol (e.g., 'SPY', 'AAPL')"),
        startDate: z.string().optional().describe("Start date filter (YYYY-MM-DD)"),
        endDate: z.string().optional().describe("End date filter (YYYY-MM-DD)"),
        riskFreeRateAnnualPct: z
          .number()
          .gt(-100)
          .lte(100)
          .optional()
          .describe(
            "Optional fixed annual risk-free rate in percentage points (for example, 2 means 2%). Omit to use historical FRED DTB3 rates.",
          ),
        capitalBasis: capitalBasisSchema.optional(),
        topDays: z
          .array(z.number().int().min(1).max(250))
          .min(1)
          .max(10)
          .optional()
          .describe(
            "Optional: report net P&L without the best N days for each N (e.g. [1, 5, 10]), " +
              "the share of total P&L those days carry, and the share of positive calendar years. " +
              "Days are realization (close) dates, as in get_period_returns.",
          ),
      }),
    },
    withSyncedBlock(
      baseDir,
      async (
        {
          blockId,
          strategy,
          tickerFilter,
          startDate,
          endDate,
          riskFreeRateAnnualPct,
          capitalBasis,
          topDays,
        },
        { syncResult },
      ) => {
        try {
          const block = await loadBlock(baseDir, blockId);
          const allTrades = block.trades;
          let trades = allTrades;
          const dailyLogs = block.dailyLogs;

          // Apply filters
          trades = filterByStrategy(trades, strategy);
          let tradesBeforeWindow = filterRealizedBefore(trades, startDate);
          trades = filterByRealizationDateRange(trades, startDate, endDate);

          // Apply ticker filter (supports both explicit ticker columns and legs-derived symbols)
          if (tickerFilter) {
            const tickerLower = tickerFilter.toLowerCase();
            const matchesTicker = (t: Trade): boolean =>
              resolveTradeTicker(t).toLowerCase() === tickerLower;
            trades = trades.filter(matchesTicker);
            tradesBeforeWindow = tradesBeforeWindow.filter(matchesTicker);
          }

          if (trades.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `No trades found matching the specified filters.`,
                },
              ],
            };
          }

          // Filter daily logs by date range when date filters are provided
          // Only applies when not strategy-filtered (daily logs represent full portfolio)
          const isSubsetFiltered = !!strategy || !!tickerFilter;
          if (isSubsetFiltered) {
            trades = rebuildSubsetEquity(trades, allTrades, dailyLogs);
          }
          let filteredDailyLogs = dailyLogs;
          if (!isSubsetFiltered && (startDate || endDate) && dailyLogs) {
            filteredDailyLogs = filterDailyLogsByDateRange(dailyLogs, startDate, endDate);
          }

          // When a subset filter is applied, daily logs cannot be used because they
          // represent the full portfolio rather than the selected strategy/ticker.
          const effectiveDailyLogs = isSubsetFiltered ? undefined : filteredDailyLogs;
          const baseTrades = isSubsetFiltered ? allTrades : trades;
          const tradeCapital = resolveStartingCapital(baseTrades);
          const capitalDailyLogs = isSubsetFiltered ? dailyLogs : effectiveDailyLogs;
          const dailyCapital =
            tradeCapital.source === "observed_trade_funds" && capitalDailyLogs?.length
              ? PortfolioStatsCalculator.calculateInitialCapital(baseTrades, capitalDailyLogs)
              : undefined;
          const capital =
            tradeCapital.source === "observed_trade_funds"
              ? dailyCapital !== undefined && Number.isFinite(dailyCapital) && dailyCapital > 0
                ? { amount: dailyCapital, source: "daily_log" as const }
                : tradeCapital
              : resolveStartingCapital(baseTrades, effectiveDailyLogs);
          // The calculator uses fundsAtClose for trade drawdown and CAGR too.
          // Reconstruct absent balances before calculating, not only the reported start.
          if (!isSubsetFiltered && tradeCapital.source !== "observed_trade_funds") {
            trades = rebuildMissingFundsEquity(trades, capital.amount);
          }
          // Daily observations stay the metric source exactly as before; only the
          // reported start is replaced when the daily row cannot evidence it.
          const requestCalculator = new PortfolioStatsCalculator({ riskFreeRateAnnualPct });
          const stats = requestCalculator.calculatePortfolioStats(
            trades,
            effectiveDailyLogs,
            isSubsetFiltered,
          );
          stats.initialCapital = capital.amount;
          const calculationMethodology = {
            ...requestCalculator.getCalculationMethodology(trades, effectiveDailyLogs),
            initialCapital: { source: capital.source },
          };

          // Calculate peak daily exposure
          const peakExposure = calculatePeakExposure(trades, stats.initialCapital);

          // Opt-in figures: added to the response only when requested.
          const optIn: Record<string, unknown> = {};
          if (capitalBasis || topDays) {
            const daily = dailyNetPlByCloseDate(trades);
            if (capitalBasis) {
              const { basis, amountSource } = resolveCapitalBasis(capitalBasis, capital);
              // Compounding equity at the start of a date window includes the P&L
              // realized before it. The exception is a resolved amount observed at
              // the window's own start (unfiltered by strategy or ticker), which
              // already contains that P&L.
              const amountIsAtWindowStart =
                amountSource !== "input" && amountSource !== "assumed_default" && !isSubsetFiltered;
              const plBeforeWindow =
                basis.mode === "compounding" && !amountIsAtWindowStart
                  ? tradesBeforeWindow.reduce((sum, t) => sum + getNetPl(t), 0)
                  : 0;
              optIn.capitalBasis = {
                ...summarizeCapitalBasis(daily, basis, plBeforeWindow),
                amountSource,
                ...(plBeforeWindow !== 0 ? { plBeforeWindow } : {}),
              };
            }
            if (topDays) {
              const years = positiveYears(daily);
              optIn.plWithoutBestDays = plWithoutBestDays(daily, topDays);
              optIn.positiveYearShare = years.share;
              optIn.yearlyNetPl = years.perYear;
              optIn.topDaysMethodology =
                "Net P&L summed per realization (close) date; best days = highest positive daily " +
                "net P&L, ties to the earlier date; shareOfTotal = removed P&L / total net P&L " +
                "(null when the total is not positive); a year is positive when its net P&L > 0.";
            }
          }

          // Brief summary for user display
          const summary = `Stats: ${blockId}${strategy ? ` (${strategy})` : ""} | ${stats.totalTrades} trades | Win: ${formatPercent(stats.winRate * 100)} | Net P&L: ${formatCurrency(stats.netPl)} | Sharpe: ${formatRatio(stats.sharpeRatio)}`;

          // Build structured data for Claude reasoning - include full PortfolioStats
          const structuredData = {
            blockId,
            filters: {
              strategy: strategy ?? null,
              tickerFilter: tickerFilter ?? null,
              startDate: startDate ?? null,
              endDate: endDate ?? null,
              riskFreeRateAnnualPct: riskFreeRateAnnualPct ?? null,
            },
            stats: {
              totalTrades: stats.totalTrades,
              winningTrades: stats.winningTrades,
              losingTrades: stats.losingTrades,
              breakEvenTrades: stats.breakEvenTrades,
              winRate: stats.winRate,
              totalPl: stats.totalPl,
              netPl: stats.netPl,
              totalCommissions: stats.totalCommissions,
              avgWin: stats.avgWin,
              avgLoss: stats.avgLoss,
              maxWin: stats.maxWin,
              maxLoss: stats.maxLoss,
              profitFactor: stats.profitFactor,
              sharpeRatio: stats.sharpeRatio,
              sortinoRatio: stats.sortinoRatio,
              calmarRatio: stats.calmarRatio,
              maxDrawdown: stats.maxDrawdown,
              timeInDrawdown: stats.timeInDrawdown,
              kellyPercentage: stats.kellyPercentage,
              cagr: stats.cagr,
              initialCapital: stats.initialCapital,
              avgDailyPl: stats.avgDailyPl,
              maxWinStreak: stats.maxWinStreak,
              maxLossStreak: stats.maxLossStreak,
              currentStreak: stats.currentStreak,
              monthlyWinRate: stats.monthlyWinRate,
              weeklyWinRate: stats.weeklyWinRate,
            },
            peakExposure: {
              byDollars: peakExposure.peakByDollars,
              byPercent: peakExposure.peakByPercent,
            },
            calculationMethodology,
            ...optIn,
            // Add sync info if sync occurred
            ...(syncResult.status === "synced"
              ? { syncInfo: { status: "synced", tradeCount: syncResult.tradeCount } }
              : {}),
            // Add sync warning if sync errored (continuing with potentially stale data)
            ...(syncResult.status === "error" ? { syncWarning: syncResult.error } : {}),
          };

          return createToolOutput(summary, structuredData);
        } catch (error) {
          return {
            content: [
              {
                type: "text",
                text: `Error calculating statistics: ${(error as Error).message}`,
              },
            ],
            isError: true,
          };
        }
      },
    ),
  );
}
