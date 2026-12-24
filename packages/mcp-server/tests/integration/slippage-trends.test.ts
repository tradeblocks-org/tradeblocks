import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, it, expect } from "@jest/globals";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerSlippageTrendsTool } from "../../src/tools/reports/slippage-trends.ts";
import { registerEdgeDecayTools } from "../../src/tools/edge-decay.ts";
import { closeConnection } from "../../src/test-exports.ts";

type ToolResult = {
  structuredContent?: Record<string, unknown>;
  content: Array<{ text?: string }>;
  isError?: boolean;
};
type Handler = (input: Record<string, unknown>) => Promise<ToolResult>;

const TRADE_HEADERS =
  "Date Opened,Time Opened,Date Closed,Time Closed,Opening Price,Closing Price,Legs,Premium,No. of Contracts,P/L,Strategy,Opening Commissions + Fees,Closing Commissions + Fees,Reason For Close,Funds at Close,Margin Req.";
const REPORTING_HEADERS =
  "Date Opened,Time Opened,Date Closed,Time Closed,Opening Price,Closing Price,Legs,Initial Premium,No. of Contracts,P/L,Strategy,Reason For Close,Avg. Closing Cost";

/**
 * Build a synthetic block with 1 trade per week across 9 ISO weeks (Monday dates),
 * producing exact weekly average slippages equal to `weeklySlippages`.
 */
function buildWeeklySlippageCsvs(weeklySlippages: number[]): {
  trades: string;
  reporting: string;
} {
  const tradeRows = [TRADE_HEADERS];
  const reportingRows = [REPORTING_HEADERS];
  const baseDate = new Date(Date.UTC(2024, 0, 1)); // 2024-01-01 (Monday, ISO week 1)
  let funds = 100000;

  for (let i = 0; i < weeklySlippages.length; i++) {
    const d = new Date(baseDate.getTime() + i * 7 * 24 * 60 * 60 * 1000);
    const dateStr = d.toISOString().slice(0, 10);
    const backtestPl = 100;
    const actualPl = backtestPl + weeklySlippages[i];
    funds += backtestPl;

    tradeRows.push(
      `${dateStr},09:35:00,${dateStr},15:30:00,2.50,0.50,SPX 4800P/4750P,250,1,${backtestPl},Alpha,0,0,Target,${funds},5000`,
    );
    reportingRows.push(
      `${dateStr},09:35:00,${dateStr},15:30:00,2.50,0.50,SPX 4800P/4750P,250,1,${actualPl.toFixed(4)},Alpha,Target,0.50`,
    );
  }

  return {
    trades: tradeRows.join("\n"),
    reporting: reportingRows.join("\n"),
  };
}

async function runSlippageTrends(
  weeklySlippages: number[],
  extraArgs: Record<string, unknown> = {},
): Promise<ToolResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tb-slippage-trends-"));
  try {
    const blockPath = path.join(root, "live");
    await fs.mkdir(blockPath, { recursive: true });
    const { trades, reporting } = buildWeeklySlippageCsvs(weeklySlippages);
    await fs.writeFile(path.join(blockPath, "tradelog.csv"), trades);
    await fs.writeFile(path.join(blockPath, "reportinglog.csv"), reporting);

    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _config: unknown, handler: Handler) {
        handlers.set(name, handler);
      },
    } as unknown as McpServer;
    registerSlippageTrendsTool(server, root);

    const result = await handlers.get("analyze_slippage_trends")!({
      blockId: "live",
      scaling: "raw",
      granularity: "weekly",
      includeTimeSeries: false,
      correlationMethod: "pearson",
      minSamples: 5,
      ...extraArgs,
    });
    expect(result.isError).not.toBe(true);
    return result;
  } finally {
    await closeConnection();
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("analyze_slippage_trends Student's t p-value and thin flag", () => {
  it("reports Student's t (df = n - 2) p-value ≈ 0.0243 for n=9, t≈-2.86 example", async () => {
    const weeklySlippages = [
      28.3842, 7.9158, 12.6, 0.5158, 21.9684, -6.8842, -2.2, -14.2842, -1.2158,
    ];
    const result = await runSlippageTrends(weeklySlippages);
    const trend = result.structuredContent?.trend as {
      slope: number;
      rSquared: number;
      pValue: number;
      sampleSize: number;
      thin: boolean;
    };

    expect(trend).not.toBeNull();
    expect(trend.sampleSize).toBe(9);
    expect(trend.slope).toBeCloseTo(-3.7, 3);
    expect(trend.rSquared).toBeCloseTo(0.5389, 3);
    // Exact Student's t(7) p ≈ 0.0243 (normal approximation was 0.0042)
    expect(trend.pValue).toBeCloseTo(0.0243, 3);
    expect(typeof trend.thin).toBe("boolean");
  });

  it("flags thin=true and prints thin in summary on a leave-one-out significance flip", async () => {
    const weeklySlippages = [0.2, -0.4, 0.7, 0.0, 1.0, 0.3, 1.4, 0.6, 3.5];
    const result = await runSlippageTrends(weeklySlippages);
    const trend = result.structuredContent?.trend as {
      pValue: number;
      sampleSize: number;
      thin: boolean;
    };

    expect(trend.sampleSize).toBe(9);
    expect(trend.pValue).toBeLessThan(0.05);
    expect(trend.thin).toBe(true);
    const summaryText = result.content.map((c) => c.text ?? "").join("\n");
    expect(summaryText).toContain("thin");
  });

  it("flags thin=false and omits thin in summary on a robust 10-period trend", async () => {
    const weeklySlippages = [1.0, 2.3, 2.8, 4.1, 4.9, 6.2, 6.8, 8.1, 8.9, 10.2];
    const result = await runSlippageTrends(weeklySlippages);
    const trend = result.structuredContent?.trend as {
      pValue: number;
      sampleSize: number;
      thin: boolean;
    };

    expect(trend.sampleSize).toBe(10);
    expect(trend.pValue).toBeLessThan(0.001);
    expect(trend.thin).toBe(false);
    const summaryText = result.content.map((c) => c.text ?? "").join("\n");
    expect(summaryText).not.toContain(", thin)");
  });
});

describe("edge-decay MCP tools surface thin trends in summary and structured output", () => {
  it("analyze_period_metrics prints thin when yearly series has fewer than 8 periods", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tb-period-thin-"));
    try {
      const blockPath = path.join(root, "short");
      await fs.mkdir(blockPath, { recursive: true });
      const rows = [
        TRADE_HEADERS,
        "2022-03-10,09:35:00,2022-03-10,15:30:00,2.50,0.50,SPX,250,1,100,Alpha,0,0,Target,100100,5000",
        "2022-06-10,09:35:00,2022-06-10,15:30:00,2.50,0.50,SPX,250,1,100,Alpha,0,0,Target,100200,5000",
        "2023-03-10,09:35:00,2023-03-10,15:30:00,2.50,0.50,SPX,250,1,100,Alpha,0,0,Target,100300,5000",
        "2023-06-10,09:35:00,2023-06-10,15:30:00,2.50,0.50,SPX,250,1,-50,Alpha,0,0,Stop,100250,5000",
        "2024-03-10,09:35:00,2024-03-10,15:30:00,2.50,0.50,SPX,250,1,-50,Alpha,0,0,Stop,100200,5000",
        "2024-06-10,09:35:00,2024-06-10,15:30:00,2.50,0.50,SPX,250,1,-50,Alpha,0,0,Stop,100150,5000",
      ];
      await fs.writeFile(path.join(blockPath, "tradelog.csv"), rows.join("\n"));

      const handlers = new Map<string, Handler>();
      const server = {
        registerTool(name: string, _config: unknown, handler: Handler) {
          handlers.set(name, handler);
        },
      } as unknown as McpServer;
      registerEdgeDecayTools(server, root);

      const result = await handlers.get("analyze_period_metrics")!({ blockId: "short" });
      expect(result.isError).not.toBe(true);
      const trends = result.structuredContent?.trends as {
        yearly: { winRate: { thin: boolean; sampleSize: number } | null };
      };
      expect(trends.yearly.winRate?.sampleSize).toBe(3);
      expect(trends.yearly.winRate?.thin).toBe(true);
      const summaryText = result.content.map((c) => c.text ?? "").join("\n");
      expect(summaryText).toContain("thin");
    } finally {
      await closeConnection();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
