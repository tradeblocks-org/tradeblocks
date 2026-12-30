/**
 * Trade Inference Tool
 *
 * get_trade_inference: a strategy's mean net P&L per entry with a block-bootstrap
 * interval, and the trend of the net P&L per entry over the record.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatDateKey, getNetPl, tradeInference } from "@tradeblocks/lib";
import { loadBlock } from "../../utils/block-loader.ts";
import { createToolOutput } from "../../utils/output-formatter.ts";
import { filterByStrategy } from "../shared/filters.ts";
import { withSyncedBlock } from "../middleware/sync-middleware.ts";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const METHODOLOGY =
  "Net P&L after fees, in dollars at the size traded: with changing contract counts the result " +
  "mixes size and edge (contractCounts). Log rows with the same open date and time are one " +
  "entry. Interval: percentile interval of the mean from resampled circular blocks of " +
  "consecutive entry days, so overlapping trades stay together; block = twice the median " +
  "number of entry days within the longest holding period, at least 4 (blockEntryDays). " +
  "Trend: straight line through the net P&L per entry against the open date; pValue is " +
  "two-sided, from the slopes of records whose blocks were moved over the unchanged dates. " +
  "Under 8 blocks (minEntryDays) the status is underpowered: no interval, no trend. With " +
  "strongly overlapping trades the interval is somewhat too narrow. A straight line can be " +
  "tilted by one extreme last year. Neither figure is adjusted for having picked the strategy " +
  "among several.";

const tradeInferenceInputSchema = z.object({
  blockId: z.string().describe("Block folder name to analyze"),
  strategy: z
    .string()
    .optional()
    .describe("Strategy name (case-insensitive). Omit when the block holds one strategy."),
  dateRange: z
    .object({
      start: z.string().regex(ISO_DAY).optional().describe("First open date (YYYY-MM-DD)"),
      end: z.string().regex(ISO_DAY).optional().describe("Last open date (YYYY-MM-DD)"),
    })
    .optional()
    .describe("Only entries opened in this range, e.g. from a later start or since publication."),
  ciLevel: z.number().gt(0).lt(1).default(0.95).describe("Confidence level. Default 0.95."),
  resamples: z
    .number()
    .int()
    .min(100)
    .max(100_000)
    .default(10_000)
    .describe("Bootstrap resamples. Default 10000."),
  seed: z.number().int().default(42).describe("Seed; the same input gives the same result."),
});

type TradeInferenceInput = z.infer<typeof tradeInferenceInputSchema>;

const usd = (v: number) => `${v < 0 ? "-" : ""}$${Math.abs(v).toFixed(2)}`;

/**
 * Register the get_trade_inference MCP tool.
 */
export function registerTradeInferenceTool(server: McpServer, baseDir: string): void {
  server.registerTool(
    "get_trade_inference",
    {
      description:
        "Mean net P&L per entry of a strategy with a block-bootstrap confidence interval, and " +
        "whether it declines over the record (slope per year, end of the line, p-value). For one " +
        "strategy on its own; to compare two, use paired_bootstrap_comparison. " +
        METHODOLOGY,
      inputSchema: tradeInferenceInputSchema,
    },
    withSyncedBlock(baseDir, async (input: TradeInferenceInput) => {
      try {
        const { start, end } = input.dateRange ?? {};
        const block = await loadBlock(baseDir, input.blockId);
        const all = filterByStrategy(block.trades, input.strategy);
        const strategies = [...new Set(all.map((t) => t.strategy))];
        if (all.length === 0) {
          throw new Error(
            input.strategy
              ? `No trades found for strategy "${input.strategy}".`
              : "The block has no trades.",
          );
        }
        if (strategies.length > 1) {
          throw new Error(
            `The block holds ${strategies.length} strategies; pass strategy to pick one.`,
          );
        }
        const trades = all.filter((t) => {
          const opened = formatDateKey(t.dateOpened);
          return (start === undefined || opened >= start) && (end === undefined || opened <= end);
        });
        if (trades.length === 0) {
          throw new Error(
            `No entries of "${strategies[0]}" opened ${start ?? "from the start"} to ${end ?? "the end"}.`,
          );
        }
        // A trade that is still open has no realized P&L.
        const closed = trades.filter((t) => t.dateClosed !== undefined);
        const openTrades = trades.length - closed.length;
        if (closed.length === 0) throw new Error("None of the entries has a close date.");
        const result = tradeInference(
          closed.map((t) => ({
            openDate: formatDateKey(t.dateOpened),
            openTime: t.timeOpened,
            closeDate: formatDateKey(t.dateClosed!),
            netPl: getNetPl(t),
          })),
          { ciLevel: input.ciLevel, resamples: input.resamples, seed: input.seed },
        );
        const contractCounts = new Set(closed.map((t) => t.numContracts)).size;
        const level = `${Number((100 * input.ciLevel).toFixed(2))}%`;
        const { ci, trend } = result;
        const parts = [
          `Trade inference (${strategies[0]}, entries ${result.firstEntry} to ${result.lastEntry}): ` +
            `${result.entries} entries, mean net P&L ${usd(result.meanPerEntry)} per entry` +
            (ci.low === null || ci.high === null
              ? `; no interval or trend: ${result.entryDays} entry days, ${result.minEntryDays} needed`
              : `, ${level} interval [${usd(ci.low)}, ${usd(ci.high)}]`),
        ];
        if (trend) {
          parts.push(
            `trend ${usd(trend.slopePerYear)} per entry and year, line ends at ` +
              `${usd(trend.endOfLine)}, p ${trend.pValue.toFixed(4)}`,
          );
        }
        if (contractCounts > 1) {
          parts.push(`${contractCounts} different contract counts: size and edge are mixed`);
        }
        if (openTrades > 0) parts.push(`${openTrades} trade(s) without a close date left out`);
        return createToolOutput(`${parts.join("; ")}.`, {
          blockId: input.blockId,
          strategy: strategies[0],
          dateRange: { start: start ?? null, end: end ?? null },
          contractCounts,
          openTrades,
          ...result,
          methodology: METHODOLOGY,
        });
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error in get_trade_inference: ${(error as Error).message}`,
            },
          ],
          isError: true as const,
        };
      }
    }),
  );
}
