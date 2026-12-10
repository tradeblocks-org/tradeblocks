import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, it, expect, afterEach } from "@jest/globals";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerPerformanceTools } from "../../src/tools/performance.ts";
import { registerDiscrepancyTool } from "../../src/tools/reports/discrepancies.ts";
import { registerSlippageTrendsTool } from "../../src/tools/reports/slippage-trends.ts";
import { registerStrategyMatchesTool } from "../../src/tools/reports/strategy-matches.ts";
import { registerEdgeDecayTools } from "../../src/tools/edge-decay.ts";
import { registerCoreBlockTools } from "../../src/tools/blocks/core.ts";
import { registerImportTools } from "../../src/tools/imports.ts";
import {
  loadReportingLog,
  loadBlockSettings,
  syncBlock,
  getConnection,
  upgradeToReadWrite,
  closeConnection,
} from "../../src/test-exports.ts";

type ToolResult = {
  structuredContent?: Record<string, unknown>;
  content: Array<{ text?: string }>;
  isError?: boolean;
};
type Handler = (input: Record<string, unknown>) => Promise<ToolResult>;

const TRADE_HEADERS =
  "Date Opened,Time Opened,Date Closed,Time Closed,Opening Price,Closing Price,Legs,Premium,No. of Contracts,P/L,Strategy,Opening Commissions + Fees,Closing Commissions + Fees,Reason For Close,Funds at Close,Margin Req.,Opening VIX";
const REPORTING_HEADERS =
  "Strategy,Account,Date Opened,Time Opened,Opening Price,Legs,Initial Premium,No. of Contracts,P/L,Closing Price,Date Closed,Time Closed,Days in Trade,Avg. Closing Cost,Reason For Close";

function buildXspFixture(multiplierInCsv = 1): { tradelog: string; reportinglog: string } {
  const btRows = [TRADE_HEADERS];
  const liveRows = [REPORTING_HEADERS];

  // 12 trading days across 4 weeks so slippage trends & discrepancies have enough samples
  const dates = [
    "2025-01-02",
    "2025-01-03",
    "2025-01-06",
    "2025-01-07",
    "2025-01-08",
    "2025-01-13",
    "2025-01-14",
    "2025-01-15",
    "2025-01-20",
    "2025-01-21",
    "2025-01-22",
    "2025-01-27",
  ];

  let funds = 100000;
  dates.forEach((d, idx) => {
    const btPl = idx % 3 === 0 ? -400 : 500 + idx * 20;
    funds += btPl;
    const vix = 14 + idx * 0.5;
    btRows.push(
      `${d},09:35:00,${d},15:30:00,6000,6010,SPX 5950P/5900P,15,1,${btPl},XSP-IC,0,0,Target,${funds},5000,${vix}`,
    );

    // Live XSP is 1/10th of SPX, with -$2/trade XSP slippage (-$20 SPX-equivalent)
    const livePl = ((btPl - 20) / 10) * multiplierInCsv;
    const openPx = 600 * multiplierInCsv;
    const closePx = 601 * multiplierInCsv;
    const prem = 1.5 * multiplierInCsv;
    const acct = idx % 2 === 0 ? "Tastytrade" : "Schwab";
    liveRows.push(
      `XSP-IC,${acct},${d},09:35:00,${openPx},XSP 595P/590P,${prem},1,${livePl},${closePx},${d},15:30:00,0,${1.0 * multiplierInCsv},Target`,
    );
  });

  return { tradelog: btRows.join("\n"), reportinglog: liveRows.join("\n") };
}

function createMockServer(baseDir: string): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;

  registerPerformanceTools(server, baseDir);
  registerDiscrepancyTool(server, baseDir);
  registerSlippageTrendsTool(server, baseDir);
  registerStrategyMatchesTool(server, baseDir);
  registerEdgeDecayTools(server, baseDir);
  registerCoreBlockTools(server, baseDir);
  registerImportTools(server, baseDir);
  return handlers;
}

describe("live-vs-backtest notionalMultiplier and reportinglog Account (#675)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await closeConnection();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempRoot(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tb-675-"));
    tempDirs.push(dir);
    return dir;
  }

  it("matches manual 10x-scaled reportinglog across all five comparison tools and edge decay", async () => {
    const root = await makeTempRoot();
    const rawFixture = buildXspFixture(1);
    const manual10xFixture = buildXspFixture(10);

    const rawDir = path.join(root, "xsp-raw");
    const manualDir = path.join(root, "xsp-manual-10x");
    await fs.mkdir(rawDir, { recursive: true });
    await fs.mkdir(manualDir, { recursive: true });
    await fs.writeFile(path.join(rawDir, "tradelog.csv"), rawFixture.tradelog);
    await fs.writeFile(path.join(rawDir, "reportinglog.csv"), rawFixture.reportinglog);
    await fs.writeFile(path.join(manualDir, "tradelog.csv"), manual10xFixture.tradelog);
    await fs.writeFile(path.join(manualDir, "reportinglog.csv"), manual10xFixture.reportinglog);

    const handlers = createMockServer(root);

    // 1. compare_backtest_to_actual
    const cmpScaled = await handlers.get("compare_backtest_to_actual")!({
      blockId: "xsp-raw",
      scaling: "raw",
      notionalMultiplier: 10,
      matchedOnly: true,
      detailLevel: "summary",
      outliersOnly: false,
      outliersThreshold: 2,
      groupBy: "none",
    });
    const cmpManual = await handlers.get("compare_backtest_to_actual")!({
      blockId: "xsp-manual-10x",
      scaling: "raw",
      matchedOnly: true,
      detailLevel: "summary",
      outliersOnly: false,
      outliersThreshold: 2,
      groupBy: "none",
    });
    expect(cmpScaled.isError).not.toBe(true);
    expect(cmpManual.isError).not.toBe(true);
    const s1 = cmpScaled.structuredContent!.summary as Record<string, number>;
    const s2 = cmpManual.structuredContent!.summary as Record<string, number>;
    expect(s1.totalActualPl).toBeCloseTo(s2.totalActualPl, 6);
    expect(s1.totalSlippage).toBeCloseTo(-240, 6);
    expect(s1.totalSlippage).toBeCloseTo(s2.totalSlippage, 6);

    // 2. analyze_discrepancies
    const discScaled = await handlers.get("analyze_discrepancies")!({
      blockId: "xsp-raw",
      scaling: "toReported",
      notionalMultiplier: 10,
      correlationMethod: "pearson",
      minSamples: 5,
      patternThreshold: 0.7,
    });
    const discManual = await handlers.get("analyze_discrepancies")!({
      blockId: "xsp-manual-10x",
      scaling: "toReported",
      correlationMethod: "pearson",
      minSamples: 5,
      patternThreshold: 0.7,
    });
    expect(discScaled.isError).not.toBe(true);
    expect(
      (discScaled.structuredContent!.summary as Record<string, number>).totalSlippage,
    ).toBeCloseTo(
      (discManual.structuredContent!.summary as Record<string, number>).totalSlippage,
      6,
    );

    // 3. analyze_slippage_trends
    const trendScaled = await handlers.get("analyze_slippage_trends")!({
      blockId: "xsp-raw",
      scaling: "toReported",
      notionalMultiplier: 10,
      granularity: "weekly",
      includeTimeSeries: true,
      correlationMethod: "pearson",
      minSamples: 5,
    });
    const trendManual = await handlers.get("analyze_slippage_trends")!({
      blockId: "xsp-manual-10x",
      scaling: "toReported",
      granularity: "weekly",
      includeTimeSeries: true,
      correlationMethod: "pearson",
      minSamples: 5,
    });
    expect(trendScaled.isError).not.toBe(true);
    expect(trendScaled.structuredContent!.trend).toEqual(trendManual.structuredContent!.trend);

    // 4. suggest_strategy_matches
    const matchScaled = await handlers.get("suggest_strategy_matches")!({
      blockId: "xsp-raw",
      notionalMultiplier: 10,
      correlationMethod: "pearson",
      minOverlapDays: 5,
      includeUnmatched: true,
    });
    expect(matchScaled.isError).not.toBe(true);
    expect(matchScaled.structuredContent!.exactMatches).toEqual([
      { strategy: "XSP-IC", confidence: 100 },
    ]);

    // 5. analyze_live_alignment
    const alignUnscaled = await handlers.get("analyze_live_alignment")!({
      blockId: "xsp-raw",
      scaling: "perContract",
    });
    const alignScaled = await handlers.get("analyze_live_alignment")!({
      blockId: "xsp-raw",
      scaling: "perContract",
      notionalMultiplier: 10,
    });
    const alignManual = await handlers.get("analyze_live_alignment")!({
      blockId: "xsp-manual-10x",
      scaling: "perContract",
    });
    expect(alignScaled.isError).not.toBe(true);
    const effUnscaled = (
      alignUnscaled.structuredContent!.executionEfficiency as Record<string, number>
    ).overallEfficiency;
    const effScaled = (alignScaled.structuredContent!.executionEfficiency as Record<string, number>)
      .overallEfficiency;
    const effManual = (alignManual.structuredContent!.executionEfficiency as Record<string, number>)
      .overallEfficiency;
    expect(effScaled).toBeCloseTo(effManual, 6);
    expect(effScaled / effUnscaled).toBeCloseTo(10, 6);

    // 6. analyze_edge_decay
    const decayScaled = await handlers.get("analyze_edge_decay")!({
      blockId: "xsp-raw",
      notionalMultiplier: 10,
    });
    const decayManual = await handlers.get("analyze_edge_decay")!({
      blockId: "xsp-manual-10x",
    });
    expect(decayScaled.isError).not.toBe(true);
    expect(
      (decayScaled.structuredContent!.summary as Record<string, number>).liveExecutionEfficiency,
    ).toBeCloseTo(
      (decayManual.structuredContent!.summary as Record<string, number>).liveExecutionEfficiency,
      6,
    );
  });

  it("persists notionalMultiplier via import_csv block-settings.json and supports per-call override", async () => {
    const root = await makeTempRoot();
    const fixture = buildXspFixture(1);
    const srcCsv = path.join(root, "source-reporting.csv");
    await fs.writeFile(srcCsv, fixture.reportinglog);

    const handlers = createMockServer(root);
    const imported = await handlers.get("import_csv")!({
      csvPath: srcCsv,
      blockName: "XSP Persisted",
      csvType: "reportinglog",
      notionalMultiplier: { "XSP-IC": 10 },
    });
    expect(imported.isError).not.toBe(true);
    expect(imported.structuredContent!.accounts).toEqual(["Schwab", "Tastytrade"]);
    expect(imported.structuredContent!.notionalMultiplier).toEqual({ "XSP-IC": 10 });

    const settings = await loadBlockSettings(root, "xsp-persisted");
    expect(settings).toEqual({ notionalMultiplier: { "XSP-IC": 10 } });

    // Add matching tradelog.csv and verify compare_backtest_to_actual uses persisted setting automatically
    await fs.writeFile(path.join(root, "xsp-persisted", "tradelog.csv"), fixture.tradelog);
    const cmpAuto = await handlers.get("compare_backtest_to_actual")!({
      blockId: "xsp-persisted",
      scaling: "raw",
      matchedOnly: true,
      detailLevel: "summary",
      outliersOnly: false,
      outliersThreshold: 2,
      groupBy: "none",
    });
    expect(cmpAuto.isError).not.toBe(true);
    expect(
      (cmpAuto.structuredContent!.summary as Record<string, number>).totalSlippage,
    ).toBeCloseTo(-240, 6);

    // Explicit per-call override = 1 bypasses persisted 10x setting
    const cmpOverride = await handlers.get("compare_backtest_to_actual")!({
      blockId: "xsp-persisted",
      scaling: "raw",
      notionalMultiplier: 1,
      matchedOnly: true,
      detailLevel: "summary",
      outliersOnly: false,
      outliersThreshold: 2,
      groupBy: "none",
    });
    expect(cmpOverride.isError).not.toBe(true);
    expect(
      Math.abs((cmpOverride.structuredContent!.summary as Record<string, number>).totalSlippage),
    ).toBeGreaterThan(2000);
  });

  it("preserves Account on load, migrates pre-v6 DuckDB reporting_data, and filters/groups by Account", async () => {
    const root = await makeTempRoot();
    const blockDir = path.join(root, "multi-acct");
    await fs.mkdir(blockDir, { recursive: true });

    // Two accounts trading the same strategy on the same day
    const btCsv = [
      TRADE_HEADERS,
      "2025-01-02,09:35:00,2025-01-02,15:30:00,6000,6010,SPX 5950P/5900P,15,1,500,XSP-IC,0,0,Target,100500,5000,15",
      "2025-01-03,09:35:00,2025-01-03,15:30:00,6000,6010,SPX 5950P/5900P,15,1,600,XSP-IC,0,0,Target,101100,5000,16",
    ].join("\n");
    const liveCsv = [
      REPORTING_HEADERS,
      "XSP-IC,Tastytrade,2025-01-02,09:35:00,600,XSP 595P/590P,1.5,1,48,601,2025-01-02,15:30:00,0,1.0,Target",
      "XSP-IC,Schwab,2025-01-02,09:35:00,600,XSP 595P/590P,1.5,1,45,601,2025-01-02,15:30:00,0,1.0,Target",
      "XSP-IC,Tastytrade,2025-01-03,09:35:00,600,XSP 595P/590P,1.5,1,58,601,2025-01-03,15:30:00,0,1.0,Target",
    ].join("\n");
    await fs.writeFile(path.join(blockDir, "tradelog.csv"), btCsv);
    await fs.writeFile(path.join(blockDir, "reportinglog.csv"), liveCsv);

    // 1. loadReportingLog preserves Account
    const loaded = await loadReportingLog(root, "multi-acct");
    expect(loaded.map((t) => t.account)).toEqual(["Tastytrade", "Schwab", "Tastytrade"]);

    // 2. Simulate a pre-v6 analytics.duckdb whose trades.reporting_data lacks `account`
    await getConnection(root);
    const conn = await upgradeToReadWrite(root);
    await conn.run(`CREATE SCHEMA IF NOT EXISTS trades`);
    await conn.run(`DROP TABLE IF EXISTS trades.reporting_data`);
    await conn.run(`
      CREATE TABLE trades.reporting_data (
        block_id VARCHAR NOT NULL,
        date_opened DATE NOT NULL,
        time_opened VARCHAR,
        strategy VARCHAR,
        legs VARCHAR,
        initial_premium DOUBLE,
        num_contracts INTEGER,
        pl DOUBLE NOT NULL,
        date_closed DATE,
        time_closed VARCHAR,
        closing_price DOUBLE,
        avg_closing_cost DOUBLE,
        reason_for_close VARCHAR,
        opening_price DOUBLE,
        ticker VARCHAR
      )
    `);
    await closeConnection();

    // Opening in read-write mode must run ensureReportingDataTable ALTER TABLE migration and populate account
    await upgradeToReadWrite(root);
    const syncResult = await syncBlock("multi-acct", root);
    expect(syncResult.error).toBeUndefined();
    expect(syncResult.status).toBe("synced");
    const readConn = await getConnection(root);
    const reader = await readConn.runAndReadAll(
      `SELECT account, COUNT(*) AS cnt FROM trades.reporting_data WHERE block_id = 'multi-acct' GROUP BY account ORDER BY account`,
    );
    expect(reader.getRows().map((r) => [r[0], Number(r[1])])).toEqual([
      ["Schwab", 1],
      ["Tastytrade", 2],
    ]);

    const handlers = createMockServer(root);

    // 3. get_reporting_log_stats returns byAccount breakdown and supports account filter
    const statsAll = await handlers.get("get_reporting_log_stats")!({ blockId: "multi-acct" });
    expect(statsAll.isError).not.toBe(true);
    expect(statsAll.structuredContent!.accounts).toEqual(["Schwab", "Tastytrade"]);
    const byAccount = statsAll.structuredContent!.byAccount as Record<
      string,
      { tradeCount: number; totalPL: number }
    >;
    expect(byAccount.Tastytrade.tradeCount).toBe(2);
    expect(byAccount.Tastytrade.totalPL).toBeCloseTo(106);
    expect(byAccount.Schwab.tradeCount).toBe(1);
    expect(byAccount.Schwab.totalPL).toBeCloseTo(45);

    const statsSchwab = await handlers.get("get_reporting_log_stats")!({
      blockId: "multi-acct",
      account: "schwab",
    });
    expect(statsSchwab.structuredContent!.totalTrades).toBe(1);
    expect(statsSchwab.structuredContent!.totalPL).toBeCloseTo(45);

    // 4. compare_backtest_to_actual groupBy: "account" splits same-day multi-account trades
    const grouped = await handlers.get("compare_backtest_to_actual")!({
      blockId: "multi-acct",
      scaling: "raw",
      notionalMultiplier: 10,
      matchedOnly: true,
      detailLevel: "summary",
      outliersOnly: false,
      outliersThreshold: 2,
      groupBy: "account",
    });
    expect(grouped.isError).not.toBe(true);
    const groups = grouped.structuredContent!.groups as Array<{
      groupKey: string;
      matchedCount: number;
      totalSlippage: number;
    }>;
    const byKey = new Map(groups.map((g) => [g.groupKey, g]));
    expect(byKey.get("Tastytrade")).toMatchObject({ matchedCount: 2, totalSlippage: -40 });
    expect(byKey.get("Schwab")).toMatchObject({ matchedCount: 1, totalSlippage: -50 });

    // 5. compare_backtest_to_actual account filter isolates one account
    const onlySchwab = await handlers.get("compare_backtest_to_actual")!({
      blockId: "multi-acct",
      account: "Schwab",
      scaling: "raw",
      notionalMultiplier: 10,
      matchedOnly: true,
      detailLevel: "summary",
      outliersOnly: false,
      outliersThreshold: 2,
      groupBy: "none",
    });
    expect(onlySchwab.isError).not.toBe(true);
    expect(
      (onlySchwab.structuredContent!.summary as Record<string, number>).matchedComparisons,
    ).toBe(1);
    expect(
      (onlySchwab.structuredContent!.summary as Record<string, number>).totalSlippage,
    ).toBeCloseTo(-50);
  });
});
