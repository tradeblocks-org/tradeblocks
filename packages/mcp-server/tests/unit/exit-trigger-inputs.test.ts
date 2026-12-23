/**
 * Trigger inputs of analyze_exit_triggers and batch_exit_analysis, called through
 * an MCP client: every accepted input reaches the calculation, and a combination
 * without a clear meaning is refused. The replay is synthetic.
 */
import { jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ReplayResult } from "../../src/utils/trade-replay.ts";

const handleReplayTrade = jest.fn<() => Promise<ReplayResult>>();
const getConnection = jest.fn(async () => ({
  runAndReadAll: async () => ({ getRows: () => [[0, 0, "2026-01-05"]] }),
}));
jest.unstable_mockModule("../../src/tools/replay.ts", () => ({ handleReplayTrade }));
jest.unstable_mockModule("../../src/db/connection.ts", () => ({ getConnection }));

const { registerExitAnalysisTools } = await import("../../src/tools/exit-analysis.ts");
const { registerBatchExitAnalysisTools } = await import("../../src/tools/batch-exit-analysis.ts");

// Raw leg deltas per minute. Legs 0 and 2 are short, so their position delta has
// the opposite sign: leg 0 goes 0.2, 0.4, 0.7 and leg 2 goes -0.1, -0.2, -0.3.
const LEG_DELTAS = [
  [-0.2, -0.05, 0.1, 0.02],
  [-0.4, -0.1, 0.2, 0.04],
  [-0.7, -0.2, 0.3, 0.06],
];
const NET_DELTAS = [0.1, 0.2, 0.4];
const QUANTITIES = [-1, 1, -1, 1];

function replay(): ReplayResult {
  const pnlPath = LEG_DELTAS.map((deltas, i) => ({
    timestamp: `2026-01-05 10:0${i}`,
    strategyPnl: -100 * i,
    legPrices: [5, 1, 4, 1],
    netDelta: NET_DELTAS[i],
    legGreeks: deltas.map((delta) => ({ delta, gamma: 0, theta: 0, vega: 0, iv: 0.2 })),
  }));
  return {
    pnlPath,
    mfe: 0,
    mae: -200,
    mfeTimestamp: pnlPath[0].timestamp,
    maeTimestamp: pnlPath[2].timestamp,
    totalPnl: -200,
    legs: QUANTITIES.map((quantity, i) => ({
      occTicker: `SPXW260115P0${6000 - i}000`,
      quantity,
      entryPrice: 1,
      multiplier: 100,
    })),
  };
}

type Trigger = Record<string, unknown>;
type Fired = { firstToFire: { index: number; detail?: string } | null };

let client: Client;
let server: McpServer;

beforeEach(async () => {
  handleReplayTrade.mockReset().mockImplementation(async () => replay());
  server = new McpServer({ name: "test", version: "0" });
  registerExitAnalysisTools(server, "/unused", {} as never);
  registerBatchExitAnalysisTools(server, "/unused", {} as never);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterEach(async () => {
  await client.close();
  await server.close();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  return { ...result, text: result.content.map((c) => c.text ?? "").join("\n") };
}
const analyze = (args: Record<string, unknown>) =>
  call("analyze_exit_triggers", { block_id: "b", trade_index: 0, triggers: [], ...args });
const batch = (args: Record<string, unknown>) =>
  call("batch_exit_analysis", { block_id: "b", candidate_policy: [], ...args });

async function overall(trigger: Trigger): Promise<Fired["firstToFire"]> {
  const result = await analyze({ triggers: [trigger] });
  expect(result.isError).not.toBe(true);
  return (result.structuredContent!.overall as Fired).firstToFire;
}
async function inGroup(trigger: Trigger, leg_indices = [2, 3]): Promise<Fired["firstToFire"]> {
  const result = await analyze({
    leg_groups: [{ label: "calls", leg_indices, triggers: [trigger] }],
  });
  expect(result.isError).not.toBe(true);
  return (result.structuredContent!.legGroups as Array<{ result: Fired }>)[0].result.firstToFire;
}

describe("analyze_exit_triggers passes the directional inputs on", () => {
  test("positionDelta uses exitAbove and exitBelow", async () => {
    expect((await overall({ type: "positionDelta", exitAbove: 0.3 }))!.index).toBe(2);
    expect((await overall({ type: "positionDelta", exitBelow: 0.15 }))!.index).toBe(0);
    expect(await overall({ type: "positionDelta", exitBelow: 0.05 })).toBeNull();
  });

  test("perLegDelta uses legIndex with a bound or with threshold", async () => {
    expect((await overall({ type: "perLegDelta", legIndex: 0, exitAbove: 0.5 }))!.index).toBe(2);
    expect((await overall({ type: "perLegDelta", legIndex: 2, exitBelow: -0.15 }))!.index).toBe(1);
    // Every leg would fire at once on leg 0; leg 2 alone reaches 0.2 one minute later.
    expect((await overall({ type: "perLegDelta", threshold: 0.2 }))!.index).toBe(0);
    expect((await overall({ type: "perLegDelta", threshold: 0.2, legIndex: 2 }))!.index).toBe(1);
  });

  test("a threshold of 0 next to a bound is accepted and has no effect", async () => {
    const trigger = { type: "positionDelta", threshold: 0, exitAbove: 0.3 };
    expect((await overall(trigger))!.index).toBe(2);
  });
});

describe("analyze_exit_triggers inside leg groups", () => {
  test("positionDelta uses the bound", async () => {
    expect((await inGroup({ type: "positionDelta", exitAbove: 0.3 }))!.index).toBe(2);
  });

  test("legIndex counts the position's legs, in the check and in the text", async () => {
    const byIndex = await inGroup({ type: "perLegDelta", legIndex: 2, exitBelow: -0.15 });
    expect(byIndex!.index).toBe(1);
    expect(byIndex!.detail).toContain("Leg 2 delta -0.2000");
    const anyLeg = await inGroup({ type: "perLegDelta", threshold: 0.25 });
    expect(anyLeg!.index).toBe(2);
    expect(anyLeg!.detail).toContain("Leg 2 delta");
  });

  test("a legIndex outside the group is refused before the replay", async () => {
    const result = await analyze({
      leg_groups: [
        {
          label: "calls",
          leg_indices: [2, 3],
          triggers: [{ type: "perLegDelta", legIndex: 0, exitAbove: 0.5 }],
        },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('leg group "calls": legIndex 0 is not one of its leg_indices');
    expect(handleReplayTrade).not.toHaveBeenCalled();
  });
});

describe("inputs without a clear meaning are refused", () => {
  const REFUSED: Array<[string, Trigger, string]> = [
    [
      "a bound with a threshold",
      { type: "positionDelta", threshold: 0.5, exitAbove: 0.3 },
      "exitAbove replaces threshold",
    ],
    [
      "both bounds",
      { type: "positionDelta", exitAbove: 0.5, exitBelow: -0.5 },
      "Give either exitAbove or exitBelow",
    ],
    [
      "a bound without a leg",
      { type: "perLegDelta", exitBelow: -0.5 },
      "perLegDelta with exitBelow needs legIndex",
    ],
    [
      "a bound on another trigger",
      { type: "stopLoss", threshold: 0, exitBelow: -500 },
      "exitBelow applies to positionDelta and perLegDelta only",
    ],
    [
      "legIndex on another trigger",
      { type: "positionDelta", threshold: 0.5, legIndex: 1 },
      "legIndex applies to perLegDelta only",
    ],
    ["no threshold and no bound", { type: "stopLoss" }, "stopLoss needs a threshold"],
  ];

  test.each(REFUSED)("%s", async (_name, trigger, message) => {
    for (const result of [
      await analyze({ triggers: [trigger] }),
      await analyze({ leg_groups: [{ label: "g", leg_indices: [0, 1], triggers: [trigger] }] }),
      await batch({ candidate_policy: [trigger] }),
    ]) {
      expect(result.isError).toBe(true);
      expect(result.text).toContain(message);
    }
    expect(handleReplayTrade).not.toHaveBeenCalled();
  });

  test("a leg the position does not have", async () => {
    const result = await analyze({
      triggers: [{ type: "perLegDelta", legIndex: 4, exitAbove: 0.5 }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("legIndex 4 does not exist: the position has 4 leg(s)");
  });
});

describe("batch_exit_analysis", () => {
  test("refuses leg_groups and names the tool to use", async () => {
    const triggers = [{ type: "stopLoss", threshold: 100 }];
    for (const leg_groups of [[{ label: "g", leg_indices: [0], triggers }], []]) {
      const result = await batch({ candidate_policy: triggers, leg_groups });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("leg_groups is not supported by batch_exit_analysis");
      expect(result.text).toContain("Use analyze_exit_triggers");
    }
    expect(handleReplayTrade).not.toHaveBeenCalled();
  });

  test("accepts a bound without a threshold", async () => {
    const result = await batch({
      candidate_policy: [{ type: "positionDelta", exitAbove: 0.3 }],
      format: "full",
    });
    expect(result.isError).not.toBe(true);
    const [trade] = result.structuredContent!.perTrade as Array<Record<string, unknown>>;
    expect(trade).toMatchObject({ triggerFired: "positionDelta", candidatePnl: -200 });
  });
});

test("the published schemas state the rules", async () => {
  const { tools } = await client.listTools();
  const text = (name: string) => JSON.stringify(tools.find((t) => t.name === name));
  for (const name of ["analyze_exit_triggers", "batch_exit_analysis"]) {
    expect(text(name)).toContain("exitAbove or exitBelow, which replace it");
    expect(text(name)).toContain("0-based index into the position's legs");
  }
  expect(text("batch_exit_analysis")).toContain("a call that sets it is refused");
});
