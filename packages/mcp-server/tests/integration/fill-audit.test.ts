/**
 * Integration tests for audit_fills: six SPX call calendars (fixtures/fill-audit-cases.ts)
 * imported with import_csv, their leg quotes written to a small quote slice in a term
 * partition, SPX minute bars at the exit minutes, and two trades before the quote range.
 */
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, it, expect, afterEach } from "@jest/globals";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeConnection, createMarketStores } from "../../src/test-exports.ts";
import { registerImportTools } from "../../src/tools/imports.ts";
import { registerFillAuditTool } from "../../src/tools/fill-audit.ts";
import { buildStoreFixture, type FixtureHandle } from "../fixtures/market-stores/build-fixture.ts";
import { FILL_AUDIT_CASES } from "../fixtures/fill-audit-cases.ts";

type Result = {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text: string }>;
  isError?: boolean;
};
type Handler = (input: Record<string, unknown>) => Promise<Result>;

const prevMinute = (t: string) => {
  const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) - 1;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

function tradeLog(): string {
  const rows = [
    "Date Opened,Time Opened,Date Closed,Time Closed,Legs,Premium,No. of Contracts,P/L,Reason For Close," +
      "Opening Commissions + Fees,Closing Commissions + Fees,Strategy",
  ];
  const before = [
    ["2019-05-03", "2019-06-07", "1 Jun 21 2900 C STO 40.00 | 1 Jul 19 2900 C BTO 55.00"],
    ["2019-05-10", "2019-06-14", "1 Jun 28 2850 C STO 41.00 | 1 Jul 26 2850 C BTO 56.00"],
  ];
  for (const [open, close, legs] of before)
    rows.push(`${open},10:00:00,${close},11:00:00,${legs},-1500,1,100,Profit Target,3.2,3.2,CAL`);
  for (const { trade: t } of FILL_AUDIT_CASES) {
    const closing = (t.comm - 3.2).toFixed(1);
    rows.push(
      `${t.dateOpened},${t.timeOpened},${t.dateClosed},${t.timeClosed},${t.legs},${t.premium},${t.n},` +
        `${t.pl},${t.reasonForClose},3.2,${closing},CAL`,
    );
  }
  return rows.join("\n") + "\n";
}

describe("audit_fills", () => {
  let fixture: FixtureHandle;
  let root = "";
  let call: Handler;

  async function setup(withQuotes = true) {
    await closeConnection();
    fixture = await buildStoreFixture({ parquetMode: false });
    const stores = createMarketStores(fixture.ctx);
    if (withQuotes) {
      const byDate = new Map<string, Parameters<typeof stores.quote.writeQuotes>[2]>();
      const add = (date: string, row: Parameters<typeof stores.quote.writeQuotes>[2][number]) =>
        byDate.set(date, [...(byDate.get(date) ?? []), row]);
      for (const c of FILL_AUDIT_CASES)
        for (const q of c.quotes) {
          if (q.prevMid !== null)
            add(q.date, {
              occ_ticker: q.ticker,
              timestamp: `${q.date} ${prevMinute(q.time)}`,
              bid: q.prevMid,
              ask: q.prevMid,
            });
          if (q.bid !== null && q.ask !== null)
            add(q.date, {
              occ_ticker: q.ticker,
              timestamp: `${q.date} ${q.time}`,
              bid: q.bid,
              ask: q.ask,
            });
        }
      for (const [date, rows] of byDate) await stores.quote.writeQuotes("SPX_TERM", date, rows);
      for (const c of FILL_AUDIT_CASES)
        if (c.spot)
          await stores.spot.writeBars("SPX", c.trade.dateClosed, [
            {
              ...c.spot,
              date: c.trade.dateClosed,
              time: c.trade.timeClosed.slice(0, 5),
              volume: 0,
              ticker: "SPX",
            },
          ]);
    }
    root = await fs.mkdtemp(path.join(os.tmpdir(), "tb-fill-audit-"));
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _config: unknown, handler: Handler) {
        handlers.set(name, handler);
      },
    } as McpServer;
    registerImportTools(server, root);
    registerFillAuditTool(server, root, stores);
    const csvPath = path.join(root, "cal.csv");
    await fs.writeFile(csvPath, tradeLog());
    const imported = await handlers.get("import_csv")!({ csvPath, blockName: "CAL" });
    expect(imported.isError).not.toBe(true);
    call = (args) => handlers.get("audit_fills")!(args);
  }

  afterEach(async () => {
    await closeConnection();
    fixture?.cleanup();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  const ARGS = {
    blockId: "cal",
    underlying: "SPX",
    quotePartitions: ["SPX", "SPX_TERM"],
    seed: 42,
    random: 6,
    worstDays: 1,
    bestDays: 1,
    tolerancePerShare: 0.05,
    artifact: { widthOverMid: 0.5, midJump: 0.2 },
  };

  it("audits every leg of the sampled trades as the reference and flags exactly the two artifacts", async () => {
    await setup();
    const r = await call(ARGS);
    expect(r.isError).not.toBe(true);
    const out = r.structuredContent!;
    expect(out).toMatchObject({
      quoteRange: { from: "2024-01-08", through: "2024-08-30" },
      tradesInRecord: 8,
      tradesInQuoteRange: 6,
      notCheckedShare: 0.25,
      exitPriceSource: "net",
      counts: {
        sampled: 6,
        quoted: 6,
        notQuoted: 0,
        outsideQuotes: 0,
        artifacts: 2,
        settledExits: 2,
      },
    });
    const sample = out.sample as Record<string, unknown>[];
    for (const c of FILL_AUDIT_CASES) {
      const s = sample.find((x) => x.dateOpened === c.trade.dateOpened)!;
      expect(s).toMatchObject(c.expected);
      expect(s.drawnAs).toEqual(
        c.name === "expiryExit1600"
          ? ["random", "worstDay"]
          : c.name === "brokenBothLegs"
            ? ["random", "bestDay"]
            : ["random"],
      );
    }
    const flagged = sample
      .filter((s) => (s.artifacts as unknown[]).length)
      .map((s) => s.dateOpened);
    expect(flagged.sort()).toEqual(["2024-01-08", "2024-02-05"]);
  });

  it("answers no quotes with an empty sample and a reason, never a pass", async () => {
    await setup(false);
    const r = await call(ARGS);
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toMatchObject({
      quoteRange: null,
      tradesInQuoteRange: 0,
      sample: [],
      notCheckedShare: 1,
      notRunReason: expect.stringMatching(/no quotes in SPX, SPX_TERM.*import_option_archive/),
    });
  });

  it("lists profit-target closes far beyond the target, without any stored quote", async () => {
    await setup(false);
    // the first two trades: premium -1500, P/L 100 after 6.40 in fees; 1 % target = 15, multiple 7.09
    const profitTarget = { type: "percentage", value: 1, maxMultiple: 3 };
    const r = await call({ ...ARGS, profitTarget });
    const over = r.structuredContent!.targetOvershoots as {
      count: number;
      pl: number;
      trades: Array<Record<string, unknown>>;
    };
    expect(over).toMatchObject({ profitTarget, unusable: 0 });
    expect(over.trades).toHaveLength(over.count);
    expect(over.trades.filter((t) => t.pl === 100)).toEqual([
      expect.objectContaining({ dateOpened: "2019-05-03", targetAmount: 15, multiple: 7.09 }),
      expect.objectContaining({ dateOpened: "2019-05-10", targetAmount: 15, multiple: 7.09 }),
    ]);
    expect(r.content?.[0]?.text).toMatch(/profit-target closes exceed 3 times the target/);
  });

  it("answers as before without profitTarget", async () => {
    await setup(false);
    const r = await call(ARGS);
    expect(r.structuredContent).not.toHaveProperty("targetOvershoots");
    expect(r.content?.[0]?.text).not.toMatch(/profit-target/);
  });

  it("refuses an unknown strategy, naming the block's strategies", async () => {
    await setup();
    const r = await call({ ...ARGS, strategy: "OTHER" });
    expect(r.isError).toBe(true);
    expect(r.content?.[0]?.text).toMatch(/strategy "OTHER" is not in block cal \(CAL\)/);
  });
});
