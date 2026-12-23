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

const handleReplayTrade = jest.fn<(params: { trade_index?: number }) => Promise<ReplayResult>>();
// Block trades as [trade index, P&L, open date].
let blockTrades: Array<[number, number, string]> = [];
const getConnection = jest.fn(async () => ({
  runAndReadAll: async () => ({ getRows: () => blockTrades }),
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

// Minute closes by ticker; a ticker without an entry has no stored bars.
let prices: Record<string, Array<number | null>> = {};
const stores = {
  spot: {
    readBars: async (ticker: string) =>
      (prices[ticker] ?? []).flatMap((price, i) =>
        price === null
          ? []
          : [
              {
                date: "2026-01-05",
                time: `10:0${i}`,
                open: price,
                high: price,
                low: price,
                close: price,
              },
            ],
      ),
    readDailyBars: async () => [],
  },
};

let client: Client;
let server: McpServer;

beforeEach(async () => {
  prices = {};
  blockTrades = [[0, 0, "2026-01-05"]];
  handleReplayTrade.mockReset().mockImplementation(async () => replay());
  server = new McpServer({ name: "test", version: "0" });
  registerExitAnalysisTools(server, "/unused", stores as never);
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

describe("trailingStop with unit percent", () => {
  // Entry cost: each leg 1 x 100, two short and two long, so it is set per test.
  const withEntryCost = (entryPrice: number) =>
    handleReplayTrade.mockImplementation(async () => {
      const result = replay(); // P&L 0, -100, -200
      result.legs = [{ ...result.legs[1], entryPrice }];
      return result;
    });

  test("trails by a fraction of the entry cost", async () => {
    withEntryCost(3); // $300: half of it is $150
    const fired = await overall({ type: "trailingStop", threshold: 0.5, unit: "percent" });
    expect(fired!.index).toBe(2);
    expect(fired!.detail).toContain("trail $150.00");
  });

  test("a dollar trail is unchanged", async () => {
    withEntryCost(3);
    expect((await overall({ type: "trailingStop", threshold: 100 }))!.index).toBe(1);
    const amount = { type: "trailingStop", trailAmount: 200 };
    expect((await overall(amount))!.index).toBe(2);
  });
});

describe("price triggers with missing prices", () => {
  type Report = Fired & { summary: string; checks: Array<Record<string, unknown>> };
  const run = async (triggers: Trigger[]) => {
    const result = await analyze({
      triggers,
      leg_groups: [{ label: "g", leg_indices: [0, 1], triggers }],
    });
    expect(result.isError).not.toBe(true);
    const data = result.structuredContent as unknown as {
      overall: Report;
      legGroups: Array<{ result: Report }>;
    };
    return { text: result.text, overall: data.overall, group: data.legGroups[0].result };
  };

  test.each([
    ["underlyingPriceMove", "a move needs stored minute prices at two points or more"],
    ["vixMove", "a move needs stored minute prices at two points or more"],
    ["vix9dMove", "a move needs stored minute prices at two points or more"],
    ["vix9dVixRatio", "points without both a VIX9D and a VIX minute price do not count"],
  ])("%s without any price is reported as not checked", async (type, why) => {
    const { text, overall: position, group } = await run([{ type, threshold: 1 }]);
    const note = `${type} (triggers[0]) was not checked: 0 of 3 points evaluated (${why}).`;
    for (const report of [position, group]) {
      expect(report.checks).toEqual([
        { triggerIndex: 0, type, status: "notChecked", evaluated: 0, expected: 3, note },
      ]);
      expect(report.summary).toContain("No trigger could be checked.");
      expect(report.summary).toContain(note);
      expect(report.summary).not.toMatch(/No triggers? fired/);
    }
    expect(text).toContain(note);
  });

  test("says how many points had no price when only some are missing", async () => {
    prices = { VIX: [20, null, 20.1] };
    const { overall: position, group } = await run([
      { type: "stopLoss", threshold: 1000 },
      { type: "vixMove", threshold: 5 },
    ]);
    for (const report of [position, group]) {
      expect(report.checks).toEqual([
        { triggerIndex: 0, type: "stopLoss", status: "notFired", evaluated: 3, expected: 3 },
        expect.objectContaining({ status: "partlyChecked", evaluated: 2, expected: 3 }),
      ]);
      expect(report.summary).toContain("No trigger fired where it could be checked");
      expect(report.summary).toContain(
        "vixMove (triggers[1]) was only partly checked: 2 of 3 points evaluated",
      );
    }
  });

  test("says from where a move is measured when the first prices are missing", async () => {
    prices = { VIX: [null, 20, 22] };
    const { overall: position } = await run([{ type: "vixMove", threshold: 5 }]);
    expect(position.firstToFire!.index).toBe(2);
    expect(position.checks[0]).toMatchObject({ status: "fired", evaluated: 2, expected: 3 });
    expect(position.summary).toContain("measured from 2026-01-05 10:01, not from the first point");
  });

  test("a single price cannot show a move", async () => {
    prices = { SPX: [null, 6000, null] };
    const { overall: position } = await run([{ type: "underlyingPriceMove", threshold: 1 }]);
    expect(position.checks[0]).toMatchObject({ status: "notChecked", evaluated: 0, expected: 3 });
  });

  test("an unchecked trigger is named when another one fires", async () => {
    const { overall: position } = await run([
      { type: "stopLoss", threshold: 100 },
      { type: "vixMove", threshold: 5 },
    ]);
    expect(position.firstToFire!.index).toBe(1);
    expect(position.summary).toContain("vixMove (triggers[1]) was not checked");
  });

  test("the returned text never reads as not fired for an unchecked leg-group trigger", async () => {
    const vix = { type: "vixMove", threshold: 5 };
    const group = [{ label: "puts", leg_indices: [0, 1], triggers: [vix] }];
    const note = "vixMove (triggers[0]) was not checked: 0 of 3 points evaluated";

    const onlyGroup = await analyze({ leg_groups: group });
    expect(onlyGroup.text).toContain("Whole position: No triggers were given.");
    expect(onlyGroup.text).toContain(`Leg group puts: No trigger could be checked. ${note}`);
    expect(onlyGroup.text).not.toMatch(/No triggers? fired/);

    // The position's own trigger was checked and did not fire; the group's was not checked.
    const stop = { type: "stopLoss", threshold: 1000 };
    const both = await analyze({ triggers: [stop], leg_groups: group });
    expect(both.text).toContain(
      "Whole position: None of its own triggers fired across 3 data points.",
    );
    expect(both.text).toContain(`Leg group puts: No trigger could be checked. ${note}`);

    expect(both.text).not.toContain("No triggers fired");

    prices = { VIX: [20, null, 20] };
    const partly = await analyze({ leg_groups: group });
    expect(partly.text).toContain(
      "Leg group puts: No trigger fired where it could be checked across 3",
    );
    expect(partly.text).toContain("2 of 3 points evaluated");
    expect(partly.text).not.toContain("No triggers fired");
  });

  test("the text names every group with its own notes", async () => {
    const vix = { type: "vixMove", threshold: 5 };
    const result = await analyze({
      triggers: [vix],
      leg_groups: ["puts", "calls"].map((label, i) => ({
        label,
        leg_indices: [2 * i, 2 * i + 1],
        triggers: [vix],
      })),
    });
    for (const label of ["Whole position:", "Leg group puts:", "Leg group calls:"]) {
      expect(result.text).toContain(
        `${label} No trigger could be checked. vixMove (triggers[0]) was not checked`,
      );
    }
  });

  test("a delta trigger with skipped points does not read as not fired either", async () => {
    handleReplayTrade.mockImplementation(async () => {
      const result = replay();
      result.pnlPath[1].legGreeks![0].delta = null;
      return result;
    });
    const never = { type: "positionDelta", exitAbove: 5 };
    const single = await analyze({ triggers: [never] });
    const group = await analyze({
      leg_groups: [{ label: "puts", leg_indices: [0], triggers: [never] }],
    });
    for (const { text } of [single, group]) {
      expect(text).toContain("No trigger fired where it could be checked");
      expect(text).toContain("positionDelta (triggers[0]) was only partly checked: 2 of 3 points");
      expect(text).not.toContain("No triggers fired");
    }
    const many = await batch({ candidate_policy: [never] });
    expect(many.text).toContain("1 trade(s) counted as noTrigger could not be fully checked");
  });

  test("the returned text says what fired in a leg group", async () => {
    const triggers = [{ type: "positionDelta", exitAbove: 0.3 }];
    const result = await analyze({ leg_groups: [{ label: "puts", leg_indices: [0], triggers }] });
    expect(result.text).toContain("Leg group puts: positionDelta fired at 2026-01-05 10:02");
    expect(result.text).not.toContain("No triggers fired");
  });

  test("adds nothing when every price is there", async () => {
    prices = { VIX: [20, 20, 20] };
    const { overall: position } = await run([{ type: "vixMove", threshold: 5 }]);
    expect(position.checks[0]).not.toHaveProperty("note");
    expect(position.summary).toBe(
      "Whole position: None of its own triggers fired across 3 data points.",
    );
  });
});

describe("batch_exit_analysis triggers", () => {
  test.each(["underlyingPriceMove", "vixMove", "vix9dMove", "vix9dVixRatio", "dteExit"])(
    "refuses %s and names the tool to use",
    async (type) => {
      const result = await batch({
        candidate_policy: [{ type, threshold: 1, expiry: "2026-01-15" }],
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(`${type} is not supported by batch_exit_analysis`);
      expect(result.text).toContain("Use analyze_exit_triggers");
      expect(handleReplayTrade).not.toHaveBeenCalled();
    },
  );

  const firstTrade = async (args: Record<string, unknown>) => {
    const result = await batch({ format: "full", ...args });
    expect(result.isError).not.toBe(true);
    return (result.structuredContent!.perTrade as Array<Record<string, unknown>>)[0];
  };

  test("ditExit counts from the trade's own open date", async () => {
    // The trade opened on 2026-01-05; its path is one week later.
    handleReplayTrade.mockImplementation(async () => {
      const result = replay();
      for (const p of result.pnlPath) p.timestamp = p.timestamp.replace("01-05", "01-12");
      return result;
    });
    expect(
      await firstTrade({ candidate_policy: [{ type: "ditExit", threshold: 7 }] }),
    ).toMatchObject({ triggerFired: "ditExit" });
    expect(
      await firstTrade({ candidate_policy: [{ type: "ditExit", threshold: 8 }] }),
    ).toMatchObject({ triggerFired: "noTrigger" });
    const dated = await batch({
      candidate_policy: [{ type: "ditExit", threshold: 7, openDate: "2026-01-05" }],
    });
    expect(dated.isError).toBe(true);
    expect(dated.text).toContain("Leave openDate out");
  });

  test("lists a trade without the named leg instead of counting it as noTrigger", async () => {
    const result = await batch({
      candidate_policy: [{ type: "perLegDelta", legIndex: 4, exitAbove: 0.5 }],
      format: "full",
    });
    const data = result.structuredContent as {
      aggregate: { totalTrades: number };
      perTrade: unknown[];
      skippedTrades: Array<{ error: string }>;
    };
    expect(data.aggregate.totalTrades).toBe(0);
    expect(data.perTrade).toEqual([]);
    expect(data.skippedTrades).toHaveLength(1);
    expect(data.skippedTrades[0].error).toContain("legIndex 4 does not exist: the position has 4");
    expect(result.text).toContain("1 skipped, see skippedTrades");
  });

  test("counts only the trades that have the named leg", async () => {
    blockTrades = [0, 1, 2].map((index) => [index, 0, "2026-01-05"]);
    handleReplayTrade.mockImplementation(async ({ trade_index }) => {
      const result = replay();
      if (trade_index === 1) {
        // A two-leg trade between two four-leg ones.
        result.legs = result.legs.slice(0, 2);
        for (const p of result.pnlPath) p.legGreeks = p.legGreeks!.slice(0, 2);
      }
      return result;
    });
    const result = await batch({
      candidate_policy: [{ type: "perLegDelta", legIndex: 2, exitBelow: -0.15 }],
      format: "full",
    });
    const data = result.structuredContent as {
      aggregate: { totalTrades: number };
      perTrade: Array<{ tradeIndex: number; triggerFired: string }>;
      triggerAttribution: Array<{ trigger: string; count: number }>;
      skippedTrades: Array<{ tradeIndex: number; error: string }>;
    };
    expect(data.aggregate.totalTrades).toBe(2);
    expect(data.perTrade.map((t) => [t.tradeIndex, t.triggerFired])).toEqual([
      [0, "perLegDelta"],
      [2, "perLegDelta"],
    ]);
    expect(data.triggerAttribution.map((t) => [t.trigger, t.count])).toEqual([["perLegDelta", 2]]);
    expect(data.skippedTrades).toEqual([
      expect.objectContaining({
        tradeIndex: 1,
        error: "legIndex 2 does not exist: the position has 2 leg(s), numbered from 0.",
      }),
    ]);
    expect(result.text).toContain("Analyzed 2 trades (1 skipped, see skippedTrades)");
  });

  test("S/L ratio triggers use the given multiplier", async () => {
    handleReplayTrade.mockImplementation(async () => {
      const result = replay();
      for (const leg of result.legs) leg.multiplier = 10;
      return result;
    });
    // Short marks (5 + 4) x 10 over 20 x 10 = 0.45. With a multiplier of 100: 0.045.
    const policy = [{ type: "slRatioThreshold", threshold: 0.4, spreadWidth: 20 }];
    expect(await firstTrade({ candidate_policy: policy, multiplier: 10 })).toMatchObject({
      triggerFired: "slRatioThreshold",
    });
  });
});

test("the published schemas state the rules", async () => {
  const { tools } = await client.listTools();
  const text = (name: string) => JSON.stringify(tools.find((t) => t.name === name));
  for (const name of ["analyze_exit_triggers", "batch_exit_analysis"]) {
    expect(text(name)).toContain("exitAbove, exitBelow or trailAmount, which replace");
    expect(text(name)).toContain("0-based index into the position's legs");
  }
  expect(text("batch_exit_analysis")).toContain("a call that sets it is refused");
});
