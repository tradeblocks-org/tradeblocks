/**
 * Integration tests for the get_trade_inference MCP tool on a synthetic trade
 * log imported with import_csv. No real trading data is used.
 */
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, it, expect } from "@jest/globals";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TradeInferenceResult } from "@tradeblocks/lib";
import { closeConnection } from "../../src/test-exports.ts";
import { registerImportTools } from "../../src/tools/imports.ts";
import { registerTradeInferenceTool } from "../../src/tools/blocks/trade-inference.ts";

type Result = {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text: string }>;
  isError?: boolean;
};
type Handler = (input: Record<string, unknown>) => Promise<Result>;

const HEADER =
  "Date Opened,Time Opened,Date Closed,Time Closed,Legs,Premium,No. of Contracts,P/L,Strategy," +
  "Opening Commissions + Fees,Closing Commissions + Fees";

const day = (i: number) =>
  new Date(Date.parse("2020-01-06") + 7 * i * 86_400_000).toISOString().slice(0, 10);

/** 100 weekly entries: IC with two rows per entry (one per side), LONE with one row and changing size. */
function tradeLog(): string {
  const rows = [HEADER];
  for (let i = 0; i < 100; i++) {
    const d = day(i);
    const row = (time: string, contracts: number, pl: number, name: string) =>
      `${d},${time},${d},15:45:00,1 Jan 1 4000 P STO 1.20,40,${contracts},${pl},${name},1,1`;
    rows.push(row("10:00:00", 1, i % 2 ? 60 : -20, "IC"), row("10:00:00", 1, 10, "IC"));
    rows.push(row("11:00:00", i < 50 ? 1 : 2, 5, "LONE"));
  }
  return rows.join("\n") + "\n";
}

async function withTools(
  run: (call: (args: Record<string, unknown>) => Promise<Result>) => Promise<void>,
  plBasis = "net_includes_fees",
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tb-trade-inference-"));
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      handlers.set(name, handler);
    },
  } as McpServer;
  registerImportTools(server, root);
  registerTradeInferenceTool(server, root);
  try {
    const csvPath = path.join(root, "source.csv");
    await fs.writeFile(csvPath, tradeLog());
    const imported = await handlers.get("import_csv")!({ csvPath, blockName: "T", plBasis });
    expect(imported.isError).not.toBe(true);
    await run((args) =>
      handlers.get("get_trade_inference")!({
        ciLevel: 0.95,
        resamples: 1000,
        seed: 42,
        blockId: "t",
        ...args,
      }),
    );
  } finally {
    await closeConnection();
    await fs.rm(root, { recursive: true, force: true });
  }
}

const data = (r: Result) =>
  r.structuredContent as unknown as TradeInferenceResult & {
    contractCounts: number;
    strategy: string;
  };

describe("get_trade_inference", () => {
  it("gives the mean per entry with interval and trend, both sides of an entry together", async () => {
    await withTools(async (call) => {
      const result = await call({ strategy: "ic" });
      expect(result.isError).not.toBe(true);
      const d = data(result);
      expect(d.strategy).toBe("IC");
      expect(d.entries).toBe(100);
      expect(d.netPl).toBe(3000);
      expect(d.meanPerEntry).toBe(30);
      expect(d.status).toBe("resolved");
      expect(d.ci.low!).toBeLessThanOrEqual(30);
      expect(d.ci.high!).toBeGreaterThanOrEqual(30);
      expect(d.trend).not.toBeNull();
      expect(d.contractCounts).toBe(1);
      expect(result.content?.[0]?.text).toMatch(/100 entries, mean net P&L \$30\.00 per entry/);
    });
  });

  it("takes fees off once when the log is gross", async () => {
    await withTools(async (call) => {
      // Two rows per entry with $2 of fees each.
      expect(data(await call({ strategy: "IC" })).meanPerEntry).toBe(26);
    }, "gross_before_fees");
  });

  it("limits the entries by open date and says when they are too few", async () => {
    await withTools(async (call) => {
      const result = await call({ strategy: "IC", dateRange: { start: day(80) } });
      const d = data(result);
      expect(d.entries).toBe(20);
      expect(d.firstEntry).toBe(day(80));
      expect(d.status).toBe("underpowered");
      expect(result.content?.[0]?.text).toMatch(/no interval or trend: 20 entry days, 32 needed/);
      const none = await call({ strategy: "IC", dateRange: { start: "2030-01-01" } });
      expect(none.isError).toBe(true);
    });
  });

  it("names a changing size, several strategies and an unknown one", async () => {
    await withTools(async (call) => {
      const lone = await call({ strategy: "LONE" });
      expect(data(lone).contractCounts).toBe(2);
      expect(lone.content?.[0]?.text).toMatch(/2 different contract counts/);
      const both = await call({});
      expect(both.isError).toBe(true);
      expect(both.content?.[0]?.text).toMatch(/holds 2 strategies/);
      expect((await call({ strategy: "nope" })).isError).toBe(true);
    });
  });
});
