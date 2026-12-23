/**
 * Integration tests for explicit-leg entry/close clock boundaries on
 * `analyze_exit_triggers` and `replay_trade`.
 *
 * Exercises the registered MCP tool seam (through `refuseUnknownArguments`
 * strict-schema wrapping and `registerExitAnalysisTools` / `registerReplayTools`)
 * as well as `handleAnalyzeExitTriggers` and `handleReplayTrade` against real
 * DuckDB + Parquet market stores.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { tmpdir } from "os";
import { DuckDBInstance } from "@duckdb/node-api";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import { closeConnection, getConnection, getCurrentConnection } from "../../src/db/connection.ts";
import { createMarketStores, type MarketStores } from "../../src/market/stores/index.ts";
import { TickerRegistry } from "../../src/market/tickers/registry.ts";
import type { QuoteRow } from "../../src/market/stores/types.ts";
import { refuseUnknownArguments } from "../../src/tools/middleware/strict-arguments.ts";
import {
  handleAnalyzeExitTriggers,
  registerExitAnalysisTools,
} from "../../src/tools/exit-analysis.ts";
import { handleReplayTrade, registerReplayTools } from "../../src/tools/replay.ts";
import { buildTestStores } from "../fixtures/market-stores/build-stores.ts";

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

type ToolHandler = (params: Record<string, unknown>) => Promise<ToolResult>;

interface RegisteredTool {
  schema: z.ZodType<Record<string, unknown>>;
  handler: ToolHandler;
}

const TRADE_DATE = "2025-01-17";
const OCC_TICKER = "SPY250117C00470000";

const BASE_LEG = {
  ticker: "SPY",
  strike: 470,
  type: "C" as const,
  expiry: TRADE_DATE,
  quantity: 1,
  entry_price: 5.0,
};

// Entry price is 5.0 (x100 = $500).
// - 09:32 (pre-entry): mid 2.0 => P&L -$300 (breaches $200 stop loss)
// - 10:00 (entry):     mid 5.0 => P&L  $0
// - 10:01 (in-window): mid 5.5 => P&L +$50
// - 10:02 (close):     mid 5.6 => P&L +$60
// - 10:03 (post-close):mid 2.5 => P&L -$250 (breaches $200 stop loss)
function buildClockFixtureQuotes(): QuoteRow[] {
  const marks: Array<[string, number]> = [
    ["09:32", 2.0],
    ["10:00", 5.0],
    ["10:01", 5.5],
    ["10:02", 5.6],
    ["10:03", 2.5],
  ];
  return marks.map(([time, mid]) => ({
    occ_ticker: OCC_TICKER,
    timestamp: `${TRADE_DATE} ${time}`,
    bid: mid - 0.05,
    ask: mid + 0.05,
  }));
}

describe("explicit-leg entry and close clock boundaries", () => {
  let testDir: string;
  let stores: MarketStores;
  let tools: Map<string, RegisteredTool>;

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(tmpdir(), "tb-exit-clock-"));

    const writer = await DuckDBInstance.create(":memory:");
    const writerConn = await writer.connect();
    await buildTestStores({
      conn: writerConn,
      dataDir: testDir,
      parquetMode: true,
    }).quote.writeQuotes("SPY", TRADE_DATE, buildClockFixtureQuotes());
    writerConn.closeSync();

    await getConnection(testDir);
    stores = createMarketStores({
      get conn() {
        return getCurrentConnection();
      },
      dataDir: testDir,
      parquetMode: true,
      tickers: new TickerRegistry([{ underlying: "SPY", roots: ["SPY"] }]),
    });

    tools = new Map<string, RegisteredTool>();
    const rawServer = {
      registerTool(
        name: string,
        config: { inputSchema: z.ZodType<Record<string, unknown>> },
        handler: ToolHandler,
      ) {
        tools.set(name, { schema: config.inputSchema, handler });
      },
    } as unknown as McpServer;

    const strictServer = refuseUnknownArguments(rawServer);
    registerReplayTools(strictServer, testDir, stores);
    registerExitAnalysisTools(strictServer, testDir, stores);
  }, 60000);

  afterEach(async () => {
    await closeConnection();
    await fs.rm(testDir, { recursive: true, force: true });
  }, 60000);

  async function callRegisteredTool(name: string, rawInput: Record<string, unknown>) {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Tool ${name} was not registered`);
    const parsed = tool.schema.parse(rawInput);
    return tool.handler(parsed);
  }

  test("a clock that is not HH:MM is refused by both replay tools, not ignored", async () => {
    const args = { legs: [BASE_LEG], open_date: TRADE_DATE, close_date: TRADE_DATE };
    const triggers = [{ type: "stopLoss", threshold: 200 }];
    for (const clock of ["9:35", "banana", "99:99", "10:02:99"]) {
      for (const field of ["open_time", "close_time"]) {
        const call = { ...args, [field]: clock };
        await expect(callRegisteredTool("replay_trade", call)).rejects.toThrow("expected HH:MM");
        await expect(
          callRegisteredTool("analyze_exit_triggers", { ...call, triggers }),
        ).rejects.toThrow("expected HH:MM");
      }
    }
    // The stop at 10:03 is after the close and must not fire.
    const closed = await callRegisteredTool("analyze_exit_triggers", {
      ...args,
      open_time: "10:00",
      close_time: "10:02:30",
      triggers,
    });
    expect(closed.content[0].text).toContain("No triggers fired across 3 data points.");
  });

  test("pre-entry stop loss fires when open_time is omitted (with clockNote) and does not fire once open_time is supplied", async () => {
    const unclocked = await callRegisteredTool("analyze_exit_triggers", {
      legs: [BASE_LEG],
      open_date: TRADE_DATE,
      close_date: TRADE_DATE,
      close_time: "10:02",
      triggers: [{ type: "stopLoss", threshold: 200 }],
    });

    expect(unclocked.isError).not.toBe(true);
    const unclockedData = unclocked.structuredContent as {
      overall: { firstToFire: { type: string; firedAt: string; pnlAtFire: number } | null };
      clockNote?: string;
    };
    expect(unclockedData.overall.firstToFire).toEqual(
      expect.objectContaining({
        type: "stopLoss",
        firedAt: `${TRADE_DATE} 09:32`,
        pnlAtFire: -300,
      }),
    );
    expect(unclockedData.clockNote).toContain("open_time");
    expect(unclocked.content[0]?.text).toContain("Note:");
    expect(unclocked.content[0]?.text).toContain("open_time");

    const clocked = await callRegisteredTool("analyze_exit_triggers", {
      legs: [BASE_LEG],
      open_date: TRADE_DATE,
      close_date: TRADE_DATE,
      open_time: "10:00",
      close_time: "10:02",
      triggers: [{ type: "stopLoss", threshold: 200 }],
    });

    expect(clocked.isError).not.toBe(true);
    const clockedData = clocked.structuredContent as {
      overall: { firstToFire: unknown };
      clockNote?: string;
    };
    expect(clockedData.overall.firstToFire).toBeNull();
    expect("clockNote" in clockedData).toBe(false);
    expect(clocked.content[0]?.text).not.toContain("Note:");
  });

  test("post-close stop loss fires when close_time is omitted (with clockNote) and does not fire once close_time is supplied", async () => {
    const withoutCloseTime = await callRegisteredTool("analyze_exit_triggers", {
      legs: [BASE_LEG],
      open_date: TRADE_DATE,
      close_date: TRADE_DATE,
      open_time: "10:00",
      triggers: [{ type: "stopLoss", threshold: 200 }],
    });

    expect(withoutCloseTime.isError).not.toBe(true);
    const openOnlyData = withoutCloseTime.structuredContent as {
      overall: { firstToFire: { type: string; firedAt: string; pnlAtFire: number } | null };
      clockNote?: string;
    };
    expect(openOnlyData.overall.firstToFire).toEqual(
      expect.objectContaining({
        type: "stopLoss",
        firedAt: `${TRADE_DATE} 10:03`,
        pnlAtFire: -250,
      }),
    );
    expect(openOnlyData.clockNote).toContain("close clock not supplied (close_time)");
    expect(openOnlyData.clockNote).not.toContain("entry clock");
    expect(withoutCloseTime.content[0]?.text).toContain("close_time");

    const withCloseTime = await callRegisteredTool("analyze_exit_triggers", {
      legs: [BASE_LEG],
      open_date: TRADE_DATE,
      close_date: TRADE_DATE,
      open_time: "10:00",
      close_time: "10:02",
      triggers: [{ type: "stopLoss", threshold: 200 }],
    });

    expect(withCloseTime.isError).not.toBe(true);
    const boundedData = withCloseTime.structuredContent as {
      overall: { firstToFire: unknown };
      clockNote?: string;
    };
    expect(boundedData.overall.firstToFire).toBeNull();
    expect("clockNote" in boundedData).toBe(false);
  });

  test("combined [open_time, close_time] window is inclusive at boundaries and excludes marks outside it", async () => {
    const replay = await handleReplayTrade(
      {
        legs: [BASE_LEG],
        open_date: TRADE_DATE,
        close_date: TRADE_DATE,
        open_time: "10:00:00",
        close_time: "10:02:00",
        multiplier: 100,
        format: "full",
        close_at: "trade",
      },
      testDir,
      stores,
    );

    expect(replay.pnlPath.map((p) => p.timestamp)).toEqual([
      `${TRADE_DATE} 10:00`,
      `${TRADE_DATE} 10:01`,
      `${TRADE_DATE} 10:02`,
    ]);
    expect(replay.totalBars).toBe(3);
    expect(replay.mfe).toBeCloseTo(60, 6);
    expect(replay.mae).toBeCloseTo(0, 6);
    expect(replay.totalPnl).toBeCloseTo(60, 6);

    const analysis = await callRegisteredTool("analyze_exit_triggers", {
      legs: [BASE_LEG],
      open_date: TRADE_DATE,
      close_date: TRADE_DATE,
      open_time: "10:00",
      close_time: "10:02",
      triggers: [
        { type: "clockTimeExit", threshold: 0, clockTime: "10:00" },
        { type: "clockTimeExit", threshold: 0, clockTime: "10:02" },
        { type: "clockTimeExit", threshold: 0, clockTime: "10:03" },
      ],
    });

    expect(analysis.isError).not.toBe(true);
    const data = analysis.structuredContent as {
      overall: { triggers: Array<{ firedAt: string }> };
      clockNote?: string;
    };
    expect(data.overall.triggers.map((t) => t.firedAt)).toEqual([
      `${TRADE_DATE} 10:00`,
      `${TRADE_DATE} 10:02`,
    ]);
    expect("clockNote" in data).toBe(false);
  });

  test("empty post-close window throws a clear error instead of returning post-close bars", async () => {
    // Case 1: close_time strictly before first available bar (09:32)
    await expect(
      handleReplayTrade(
        {
          legs: [BASE_LEG],
          open_date: TRADE_DATE,
          close_date: TRADE_DATE,
          close_time: "09:31",
          multiplier: 100,
          format: "full",
          close_at: "trade",
        },
        testDir,
        stores,
      ),
    ).rejects.toThrow(
      /Replay unavailable: no usable option quotes at or before close 2025-01-17 09:31 for SPY250117C00470000/,
    );

    const beforeFirstBar = await callRegisteredTool("analyze_exit_triggers", {
      legs: [BASE_LEG],
      open_date: TRADE_DATE,
      close_date: TRADE_DATE,
      close_time: "09:31",
      triggers: [{ type: "stopLoss", threshold: 200 }],
    });
    expect(beforeFirstBar.isError).toBe(true);
    expect(beforeFirstBar.content[0]?.text).toContain(
      "no usable option quotes at or before close 2025-01-17 09:31",
    );

    // Case 2: close_time < open_time on same day
    await expect(
      handleReplayTrade(
        {
          legs: [BASE_LEG],
          open_date: TRADE_DATE,
          close_date: TRADE_DATE,
          open_time: "10:02",
          close_time: "10:00",
          multiplier: 100,
          format: "full",
          close_at: "trade",
        },
        testDir,
        stores,
      ),
    ).rejects.toThrow(
      /Replay unavailable: no usable option quotes at or before close 2025-01-17 10:00 \(at or after entry 2025-01-17 10:02\) for SPY250117C00470000/,
    );

    const invertedWindow = await callRegisteredTool("analyze_exit_triggers", {
      legs: [BASE_LEG],
      open_date: TRADE_DATE,
      close_date: TRADE_DATE,
      open_time: "10:02",
      close_time: "10:00",
      triggers: [{ type: "stopLoss", threshold: 200 }],
    });
    expect(invertedWindow.isError).toBe(true);
    expect(invertedWindow.content[0]?.text).toContain(
      "no usable option quotes at or before close 2025-01-17 10:00 (at or after entry 2025-01-17 10:02)",
    );
  });

  test("existing callers without open_time/close_time remain backward compatible and unknown args are still refused", async () => {
    const legacy = await callRegisteredTool("analyze_exit_triggers", {
      legs: [BASE_LEG],
      open_date: TRADE_DATE,
      close_date: TRADE_DATE,
      triggers: [{ type: "stopLoss", threshold: 200 }],
    });

    expect(legacy.isError).not.toBe(true);
    const data = legacy.structuredContent as {
      overall: { firstToFire: { firedAt: string } | null };
      clockNote?: string;
    };
    expect(data.overall.firstToFire?.firedAt).toBe(`${TRADE_DATE} 09:32`);
    expect(data.clockNote).toContain("open_time");
    expect(data.clockNote).toContain("close_time");

    const analyzeSchema = tools.get("analyze_exit_triggers")!.schema;
    expect(() =>
      analyzeSchema.parse({
        legs: [BASE_LEG],
        open_date: TRADE_DATE,
        close_date: TRADE_DATE,
        entry_time: "10:00",
        triggers: [{ type: "stopLoss", threshold: 200 }],
      }),
    ).toThrow(/Unrecognized key/);
  });

  test("tradelog mode retains existing clock resolution and omits clockNote", async () => {
    const memDb = await DuckDBInstance.create(":memory:");
    const memConn = await memDb.connect();
    try {
      await memConn.run(`CREATE SCHEMA IF NOT EXISTS trades`);
      await memConn.run(`
        CREATE TABLE trades.trade_data (
          block_id VARCHAR NOT NULL,
          date_opened DATE NOT NULL,
          time_opened VARCHAR,
          legs VARCHAR,
          premium DOUBLE,
          num_contracts INTEGER,
          pl DOUBLE NOT NULL,
          date_closed DATE,
          time_closed VARCHAR,
          ticker VARCHAR
        )
      `);
      await memConn.run(`
        INSERT INTO trades.trade_data
          (block_id, date_opened, time_opened, legs, premium, num_contracts, pl, date_closed, time_closed, ticker)
        VALUES
          ('clock-block', '2025-01-17', '10:00:00', 'SPY 470C', 5.0, 1, 60.0, '2025-01-17', '10:02:00', 'SPY')
      `);

      const result = await handleAnalyzeExitTriggers(
        {
          block_id: "clock-block",
          trade_index: 0,
          multiplier: 100,
          triggers: [{ type: "stopLoss", threshold: 200 }],
          format: "summary",
        },
        testDir,
        stores,
        memConn,
      );

      expect(result.overall.firstToFire).toBeNull();
      expect("clockNote" in result).toBe(false);
    } finally {
      memConn.closeSync();
      memDb.closeSync();
    }
  });
});
