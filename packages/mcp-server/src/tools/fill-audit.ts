/**
 * Fill Audit Tool
 *
 * audit_fills: compare a sample of a strategy's Option Omega fills with the
 * stored minute quotes (market.option_quote_minutes), per leg, and flag quote
 * artifacts. Reads only the sampled trades' leg tickers on their entry and
 * exit dates, partition by partition (no join over the quote store).
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  auditFillTrade,
  drawFillAuditSample,
  fillAuditTicker,
  findTargetOvershoots,
  formatDateKey,
  parseFillAuditLegs,
  type FillAuditBar,
  type FillAuditMinute,
} from "@tradeblocks/lib";
import type { MarketStores } from "../market/stores/index.ts";
import { loadBlock } from "../utils/block-loader.ts";
import { createToolOutput } from "../utils/output-formatter.ts";
import { withSyncedBlock } from "./middleware/sync-middleware.ts";

const FILL_AUDIT_METHODOLOGY =
  "Sample: only closed trades whose open and close dates lie inside the quote range (first to " +
  "last quote date over the partitions); `random` trades in ascending order of FNV-1a 32-bit of " +
  '"<seed>:<dateOpened> <timeOpened>" (ties by that key), plus every trade of the `worstDays` ' +
  "lowest and `bestDays` highest closing days by summed P/L; drawnAs names every way a trade " +
  "was drawn. Ticker per leg: each root of the underlying (or `roots`) is tried; the root with a " +
  "quote at the entry minute whose mid is nearest the fill is used. Entry: each leg's fill vs " +
  "bid, ask and mid at the entry minute. Exit: the trade log has no per-leg exit price, so the " +
  "exit is the net credit per contract rebuilt from P/L, opening premium, commissions and " +
  "contracts (exitPriceSource net), compared with the natural, mid and best credit of the " +
  "legs' quotes at the exit minute. An exit at or after 16:00 uses the last quoted minute at " +
  "or before it (quoteMinute names it when earlier). Only a leg expiring on the exit day " +
  "settles (expiry exit, or no quote at the exit minute): settledAtExit names it with its " +
  "intrinsic value from the underlying's minute bar at the exit minute (null without a bar), " +
  "and only the other legs' sale is compared, over the bar's low-high. outsideQuotes uses " +
  "tolerancePerShare per leg. A leg quote at a fill minute is an artifact when its width (ask - " +
  "bid) exceeds artifact.widthOverMid of its own mid, its mid moved more than artifact.midJump " +
  "against the previous quoted minute, or its bid/ask is zero or crossed. midJumpVsPrevMinute " +
  "is null when the leg has no earlier quote that day. targetOvershoots (only with profitTarget) " +
  "needs no quotes and covers every closed trade: those closed by the profit target whose P/L " +
  "before fees per contract exceeds maxMultiple times the target amount.";

/** Largest overshoots listed; `count` and `pl` cover all of them. */
const MAX_OVERSHOOTS = 50;

const PARTITION_RE = /^[A-Za-z0-9_.-]+$/;

const fillAuditInputSchema = z.object({
  blockId: z.string().describe("Block folder name of the strategy"),
  strategy: z
    .string()
    .optional()
    .describe(
      "Strategy name in that block (case-insensitive); required when the block holds more than one",
    ),
  underlying: z
    .string()
    .min(1)
    .describe("Underlying of the legs, e.g. SPX (its minute bars value a settled leg)"),
  quotePartitions: z
    .array(z.string().regex(PARTITION_RE))
    .min(1)
    .optional()
    .describe(
      "Quote partitions to read (option_quote_minutes underlying=<name>), e.g. ['SPX','SPX_TERM']; " +
        "default [underlying]. An earlier partition wins when both hold a minute.",
    ),
  roots: z
    .array(z.string().regex(/^[A-Z0-9]+$/))
    .min(1)
    .optional()
    .describe("OCC roots to try per leg; default the underlying's roots in the ticker registry"),
  seed: z.number().int().describe("Seed of the random draw"),
  random: z.number().int().min(0).describe("Number of random trades"),
  worstDays: z
    .number()
    .int()
    .min(0)
    .describe("Closing days with the lowest summed P/L: every trade drawn"),
  bestDays: z
    .number()
    .int()
    .min(0)
    .describe("Closing days with the highest summed P/L: every trade drawn"),
  tolerancePerShare: z.number().min(0).describe("Price tolerance per leg for outsideQuotes"),
  artifact: z
    .object({
      widthOverMid: z.number().positive().describe("A leg's width (ask - bid) over its own mid"),
      midJump: z
        .number()
        .positive()
        .describe("A leg's relative mid move against the previous quoted minute"),
    })
    .describe("Quote artifact thresholds"),
  profitTarget: z
    .object({
      type: z
        .enum(["percentage", "fixedAmount"])
        .describe("percentage of the premium, or fixedAmount in dollars per share"),
      value: z.number().positive().describe("The strategy's profit target, e.g. 30 for 30 %"),
      maxMultiple: z
        .number()
        .min(1)
        .default(3)
        .describe("List target closes above this multiple of the target amount (default 3)"),
    })
    .optional()
    .describe(
      "The strategy's profit target (the trade log does not hold it). With it, every closed trade " +
        "is checked for a target close far beyond the target, with or without stored quotes.",
    ),
});

type FillAuditInput = z.infer<typeof fillAuditInputSchema>;

export function registerFillAuditTool(
  server: McpServer,
  baseDir: string,
  stores: MarketStores,
): void {
  server.registerTool(
    "audit_fills",
    {
      description:
        "Audit a sample of a strategy's Option Omega fills against the stored minute quotes, per " +
        "leg at entry and exit, and flag quote artifacts (fills at the mid of a wide or jumping " +
        "quote). Compact answer: one record per sampled trade, counts, and the share of trades " +
        "outside the quote range (not checked). " +
        FILL_AUDIT_METHODOLOGY,
      inputSchema: fillAuditInputSchema,
    },
    withSyncedBlock(baseDir, async (input: FillAuditInput) => {
      try {
        return await auditFills(baseDir, stores, input);
      } catch (error) {
        return {
          content: [
            { type: "text" as const, text: `Error in audit_fills: ${(error as Error).message}` },
          ],
          isError: true as const,
        };
      }
    }),
  );
}

async function auditFills(baseDir: string, stores: MarketStores, input: FillAuditInput) {
  const underlying = input.underlying.toUpperCase();
  const partitions = input.quotePartitions ?? [underlying];
  const roots = input.roots ??
    stores.quote.tickers.list().find((e) => e.underlying === underlying)?.roots ?? [underlying];
  const block = await loadBlock(baseDir, input.blockId);
  const strategies = [...new Set(block.trades.map((t) => t.strategy))].sort();
  let name = input.strategy;
  if (name === undefined) {
    if (strategies.length !== 1)
      throw new Error(
        `block ${input.blockId} holds ${strategies.length} strategies (${strategies.join(", ")}): pass strategy`,
      );
    name = strategies[0];
  }
  const want = name.toLowerCase();
  const trades = block.trades.filter((t) => t.strategy.toLowerCase() === want && t.dateClosed);
  if (!block.trades.some((t) => t.strategy.toLowerCase() === want))
    throw new Error(
      `strategy "${name}" is not in block ${input.blockId} (${strategies.join(", ")}): pass one of them`,
    );

  const toAudit = (t: (typeof trades)[number]) => ({
    dateOpened: formatDateKey(t.dateOpened),
    timeOpened: t.timeOpened,
    dateClosed: formatDateKey(t.dateClosed!),
    timeClosed: t.timeClosed ?? "16:00:00",
    legs: t.legs,
    pl: t.pl,
    premium: t.premium,
    commissions: (t.openingCommissionsFees ?? 0) + (t.closingCommissionsFees ?? 0),
    plNetOfFees: t.plBasis !== "gross_before_fees",
    contracts: t.numContracts,
    reasonForClose: t.reasonForClose,
  });
  const over = input.profitTarget && findTargetOvershoots(trades.map(toAudit), input.profitTarget);
  const targetOvershoots = over && {
    profitTarget: input.profitTarget,
    targetCloses: over.targetCloses,
    unusable: over.unusable,
    count: over.overshoots.length,
    pl: Number(over.overshoots.reduce((a, t) => a + t.pl, 0).toFixed(2)),
    strategyPl: Number(trades.reduce((a, t) => a + t.pl, 0).toFixed(2)),
    trades: over.overshoots.slice(0, MAX_OVERSHOOTS),
  };
  const overshootText = targetOvershoots
    ? ` ${targetOvershoots.count} of ${targetOvershoots.targetCloses} profit-target closes exceed ` +
      `${input.profitTarget!.maxMultiple} times the target.`
    : "";

  const sampleRule = {
    seed: input.seed,
    random: input.random,
    worstDays: input.worstDays,
    bestDays: input.bestDays,
  };
  const head = {
    blockId: input.blockId,
    strategy: name,
    underlying,
    quotePartitions: partitions,
    roots,
    sampleRule,
    tolerancePerShare: input.tolerancePerShare,
    artifactThresholds: input.artifact,
    exitPriceSource: "net" as const,
    methodology: FILL_AUDIT_METHODOLOGY,
    ...(targetOvershoots ? { targetOvershoots } : {}),
  };

  const coverage = await Promise.all(
    partitions.map((p) => stores.quote.getCoverage(p, "1900-01-01", "2999-12-31")),
  );
  const firsts = coverage.map((c) => c.earliest).filter((d): d is string => d !== null);
  const lasts = coverage.map((c) => c.latest).filter((d): d is string => d !== null);
  if (firsts.length === 0) {
    const reason =
      `no quotes in ${partitions.join(", ")}: nothing checked. Import option quotes for ${underlying} ` +
      `(import_option_archive) or name the partitions that hold them.`;
    return createToolOutput(`Fill audit of "${name}": ${reason}${overshootText}`, {
      ...head,
      quoteRange: null,
      tradesInRecord: trades.length,
      tradesInQuoteRange: 0,
      counts: {
        sampled: 0,
        quoted: 0,
        notQuoted: 0,
        outsideQuotes: 0,
        artifacts: 0,
        settledExits: 0,
      },
      notCheckedShare: trades.length ? 1 : 0,
      notRunReason: reason,
      sample: [],
    });
  }
  const quoteRange = { from: firsts.sort()[0], through: lasts.sort()[lasts.length - 1] };

  const keyed = new Map<string, (typeof trades)[number]>();
  for (const t of trades) {
    const open = formatDateKey(t.dateOpened);
    const close = formatDateKey(t.dateClosed!);
    if (open < quoteRange.from || close > quoteRange.through) continue;
    let key = `${open} ${t.timeOpened}`;
    for (let n = 2; keyed.has(key); n++) key = `${open} ${t.timeOpened}#${n}`;
    keyed.set(key, t);
  }
  const drawn = drawFillAuditSample(
    [...keyed.entries()].map(([key, t]) => ({
      key,
      dateClosed: formatDateKey(t.dateClosed!),
      pl: t.pl,
    })),
    sampleRule,
  );

  const read = async (date: string, tickers: string[], time: string) => {
    const out = new Map<string, FillAuditMinute[]>();
    const seen = new Set<string>();
    for (const p of partitions) {
      for (const r of await stores.quote.readPartitionMinutes(p, date, tickers, time)) {
        if (seen.has(`${r.ticker} ${r.time}`)) continue; // an earlier partition wins
        seen.add(`${r.ticker} ${r.time}`);
        out.set(r.ticker, [
          ...(out.get(r.ticker) ?? []),
          { time: r.time, bid: r.bid, ask: r.ask, mid: r.mid },
        ]);
      }
    }
    return out;
  };
  const bars = new Map<string, Map<string, FillAuditBar>>();
  const barAt = async (date: string, time: string): Promise<FillAuditBar | null> => {
    if (!bars.has(date)) {
      const m = new Map<string, FillAuditBar>();
      for (const b of await stores.spot.readBars(underlying, date, date))
        if (b.time) m.set(b.time, b);
      bars.set(date, m);
    }
    return bars.get(date)!.get(time) ?? null;
  };

  const sample: Record<string, unknown>[] = [];
  const keys = [...drawn.keys()].sort();
  for (const key of keys) {
    const t = keyed.get(key)!;
    const trade = toAudit(t);
    const legs = parseFillAuditLegs(t.legs, trade.dateOpened);
    if (!legs) {
      sample.push({
        ...trade,
        drawnAs: drawn.get(key),
        legsQuoted: false,
        notQuoted: "legs not in Option Omega format",
      });
      continue;
    }
    const entryT = trade.timeOpened.slice(0, 5);
    const exitT = trade.timeClosed.slice(0, 5);
    const candidates = legs.map((l) => roots.map((r) => fillAuditTicker(r, l)));
    const entryMinutes = await read(trade.dateOpened, candidates.flat(), entryT);
    // the root quoted at the entry minute whose mid is nearest the fill (ties: roots order)
    const tickers = legs.map((l, i) => {
      let best = candidates[i][0];
      let dist = Infinity;
      for (const tk of candidates[i]) {
        const q = (entryMinutes.get(tk) ?? []).find(
          (m) => m.time === entryT && m.bid !== null && m.ask !== null,
        );
        const d = q ? Math.abs((q.mid ?? (q.bid! + q.ask!) / 2) - l.fill) : Infinity;
        if (d < dist) [best, dist] = [tk, d];
      }
      return best;
    });
    const exitMinutes = await read(trade.dateClosed, tickers, exitT);
    const exitBar = legs.some((l) => l.expiry === trade.dateClosed)
      ? await barAt(trade.dateClosed, exitT)
      : null;
    sample.push(
      auditFillTrade(trade, drawn.get(key)!, legs, {
        tickers,
        entryMinutes,
        exitMinutes,
        exitBar,
        underlying,
        quotePartitions: partitions,
        tolerancePerShare: input.tolerancePerShare,
        artifact: input.artifact,
      }),
    );
  }

  const findings = sample.flatMap(
    (s) => (s.findings as Record<string, unknown>[] | undefined) ?? [],
  );
  const counts = {
    sampled: sample.length,
    quoted: sample.filter((s) => s.legsQuoted).length,
    notQuoted: sample.filter((s) => !s.legsQuoted).length,
    outsideQuotes: findings.filter((f) => f.outsideQuotes === true).length,
    artifacts: sample.filter((s) => ((s.artifacts as unknown[] | undefined) ?? []).length > 0)
      .length,
    settledExits: sample.filter((s) => s.settledAtExit).length,
  };
  const outside = trades.length - keyed.size;
  const notCheckedShare = trades.length ? outside / trades.length : 0;
  const summary =
    `Fill audit of "${name}" in ${partitions.join(", ")} (quotes ${quoteRange.from} to ${quoteRange.through}): ` +
    `${counts.sampled} sampled of ${keyed.size} trades in the quote range (${trades.length} closed), ` +
    `${counts.quoted} quoted, ${counts.outsideQuotes} fills outside quotes, ${counts.artifacts} trade(s) with a ` +
    `quote artifact, ${counts.settledExits} exit(s) at expiry with a settled leg; ${outside} trade(s) ` +
    `(${(100 * notCheckedShare).toFixed(1)}%) outside the quote range not checked.${overshootText}`;
  return createToolOutput(summary, {
    ...head,
    quoteRange,
    tradesInRecord: trades.length,
    tradesInQuoteRange: keyed.size,
    counts,
    notCheckedShare,
    sample,
  });
}
