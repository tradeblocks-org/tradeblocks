/**
 * Every input of analyze_exit_triggers and batch_exit_analysis, called through an
 * MCP client on a synthetic position: each one is refused or changes the outcome.
 *
 * The field names come from the schemas. A field or trigger type added without a
 * row here fails the first tests.
 */
import { jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ReplayResult } from "../../src/utils/trade-replay.ts";

const handleReplayTrade = jest.fn<(params: unknown) => Promise<ReplayResult>>();
const runAndReadAll = jest.fn(async (..._args: unknown[]) => ({
  getRows: () => [[0, 40, "2026-01-05"]],
}));
jest.unstable_mockModule("../../src/tools/replay.ts", () => ({ handleReplayTrade }));
jest.unstable_mockModule("../../src/db/connection.ts", () => ({
  getConnection: async () => ({ runAndReadAll }),
}));
const { analyzeExitTriggersSchema, registerExitAnalysisTools } =
  await import("../../src/tools/exit-analysis.ts");
const { batchExitAnalysisSchema, registerBatchExitAnalysisTools } =
  await import("../../src/tools/batch-exit-analysis.ts");
const { FIELD_USE, NOT_IN_BATCH, legGroupSchema, triggerFields } =
  await import("../../src/tools/shared/exit-input-gate.ts");

// ---------------------------------------------------------------------------
// The position: short leg 0 at 5, long leg 1 at 1, so a credit of $400
// ---------------------------------------------------------------------------

const TIMES = [
  "2026-01-05 10:00",
  "2026-01-05 10:01",
  "2026-01-06 10:00",
  "2026-01-06 15:30",
  "2026-01-07 10:00",
  "2026-01-07 10:01",
];
const PNL = [0, 100, 250, 250, -20, -300];
const SHORT_MARK = [5, 6, 8, 10, 12, 15];
const PRICES: Record<string, number[]> = {
  SPX: [100, 101, 103, 106, 110, 115],
  VIX: [20, 20.5, 21, 22, 23, 24],
  VIX9D: [18, 19, 21, 23, 25, 27],
};

function replay(): ReplayResult {
  const greeks = (delta: number) => ({ delta, gamma: 0, theta: 0, vega: 0, iv: 0.2 });
  return {
    pnlPath: TIMES.map((timestamp, i) => ({
      timestamp,
      strategyPnl: PNL[i],
      legPrices: [SHORT_MARK[i], 1],
      netDelta: 0.05 + i / 10,
      legGreeks: [greeks(-(i + 1) / 10), greeks(-0.05)],
    })),
    mfe: 250,
    mae: -300,
    mfeTimestamp: TIMES[2],
    maeTimestamp: TIMES[5],
    totalPnl: -300,
    legs: [
      { occTicker: "SPXW260115P06000000", quantity: -1, entryPrice: 5, multiplier: 100 },
      { occTicker: "SPXW260115P05980000", quantity: 1, entryPrice: 1, multiplier: 100 },
    ],
  };
}
const stores = {
  spot: {
    readBars: async (ticker: string) =>
      PRICES[ticker].map((price, i) => ({
        date: TIMES[i].slice(0, 10),
        time: TIMES[i].slice(11),
        open: price,
        high: price,
        low: price,
        close: price,
      })),
    readDailyBars: async () => [],
  },
};

let client: Client;
beforeAll(async () => {
  const server = new McpServer({ name: "test", version: "0" });
  registerExitAnalysisTools(server, "/unused", stores as never);
  registerBatchExitAnalysisTools(server, "/unused", {} as never);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterAll(() => client.close());

type Args = Record<string, unknown>;
type Tool = "analyze_exit_triggers" | "batch_exit_analysis";

/** "refused", or everything the call did: replay and query inputs, and its answer. */
async function outcome(tool: Tool, args: Args): Promise<string> {
  handleReplayTrade.mockReset().mockImplementation(async () => replay());
  runAndReadAll.mockClear();
  const result = await client.callTool({ name: tool, arguments: args });
  if (result.isError) return "refused";
  return JSON.stringify([
    handleReplayTrade.mock.calls.map(([params]) => params),
    runAndReadAll.mock.calls.map((call) => call[1]),
    result.structuredContent,
  ]);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** Marks a value that is not refused but must change the outcome. */
class Changes {
  constructor(readonly value: unknown) {}
}
const changes = (value: unknown) => new Changes(value);
/** For free text and signed amounts, which have no range. */
const NO_RANGE = Symbol("no range");

interface Row {
  /** A valid input that holds the field; default: the table's base. */
  base?: Args;
  /** A second valid value: the outcome must differ. */
  other: unknown;
  missing: "refused" | "changes";
  wrongType: unknown;
  impossible: unknown;
  outOfRange: unknown;
}
const amount = (other: number, outOfRange: unknown): Row => ({
  other,
  missing: "refused",
  wrongType: "1",
  impossible: null,
  outOfRange,
});
const unit = (base: Args): Row => ({
  base: { ...base, unit: "percent" },
  other: "dollar",
  missing: "changes",
  wrongType: 1,
  impossible: "ratio",
  outOfRange: "",
});
const spreadWidth = amount(10, 0);
const contracts: Row = {
  ...amount(3, 0),
  base: { threshold: 0.2, spreadWidth: 20, contracts: 2 },
  missing: "changes",
};

const TRIGGERS: Record<string, { base: Args; fields: Record<string, Row> }> = {
  profitTarget: {
    base: { threshold: 90 },
    fields: { threshold: amount(240, changes(-50)), unit: unit({ threshold: 0.5 }) },
  },
  stopLoss: {
    base: { threshold: 50 },
    fields: { threshold: amount(400, changes(-400)), unit: unit({ threshold: 0.5 }) },
  },
  trailingStop: {
    base: { threshold: 200 },
    fields: {
      threshold: amount(400, 0),
      trailAmount: { ...amount(400, 0), base: { trailAmount: 200 } },
      unit: unit({ threshold: 0.7 }),
    },
  },
  profitAction: {
    base: { steps: [{ armAt: 100, stopAt: 50 }] },
    fields: {
      steps: {
        other: [{ armAt: 100, stopAt: -100 }],
        missing: "refused",
        wrongType: "100",
        impossible: [],
        outOfRange: [{ armAt: 100, stopAt: 50, closeAllocationPct: 2 }],
      },
      unit: unit({ steps: [{ armAt: 0.25, stopAt: -0.2 }] }),
    },
  },
  dteExit: {
    base: { threshold: 1, expiry: "2026-01-07" },
    fields: {
      threshold: amount(0, -1),
      expiry: {
        other: "2026-01-06",
        missing: "refused",
        wrongType: 20260107,
        impossible: "2026-02-30",
        outOfRange: "2026-01-04",
      },
    },
  },
  ditExit: {
    base: { threshold: 1, openDate: "2026-01-05" },
    fields: {
      threshold: amount(2, -1),
      openDate: {
        other: "2026-01-04",
        missing: "refused",
        wrongType: 20260105,
        impossible: "2026-99-99",
        outOfRange: "2026-01-06",
      },
    },
  },
  clockTimeExit: {
    base: { clockTime: "10:01" },
    fields: {
      clockTime: {
        other: "15:30",
        missing: "changes",
        wrongType: 10,
        impossible: "25:00",
        outOfRange: "9:45",
      },
    },
  },
  underlyingPriceMove: { base: { threshold: 3 }, fields: { threshold: amount(10, 0) } },
  vixMove: { base: { threshold: 5 }, fields: { threshold: amount(15, -5) } },
  vix9dMove: { base: { threshold: 10 }, fields: { threshold: amount(40, 0) } },
  vix9dVixRatio: { base: { threshold: 1.04 }, fields: { threshold: amount(1.12, 0) } },
  positionDelta: {
    base: { threshold: 0.3 },
    fields: {
      threshold: amount(0.5, 0),
      exitAbove: { ...amount(0.5, changes(5)), base: { exitAbove: 0.3 } },
      exitBelow: { ...amount(0.04, changes(-5)), base: { exitBelow: 0.1 } },
    },
  },
  perLegDelta: {
    base: { threshold: 0.3 },
    fields: {
      threshold: amount(0.5, 0),
      legIndex: {
        base: { threshold: 0.06, legIndex: 1 },
        other: 0,
        missing: "changes",
        wrongType: "1",
        impossible: 0.5,
        outOfRange: 2,
      },
      exitAbove: { ...amount(0.55, changes(5)), base: { legIndex: 0, exitAbove: 0.35 } },
      exitBelow: { ...amount(-0.2, changes(-5)), base: { legIndex: 1, exitBelow: -0.01 } },
    },
  },
  slRatioThreshold: {
    base: { threshold: 0.45, spreadWidth: 20 },
    fields: { threshold: amount(0.7, 0), spreadWidth, contracts },
  },
  slRatioMove: {
    base: { threshold: 0.5, spreadWidth: 20 },
    fields: {
      threshold: amount(1.5, changes(-0.1)),
      spreadWidth,
      contracts: { ...contracts, base: { threshold: 0.5, spreadWidth: 20, contracts: 2 } },
    },
  },
};

/** The named exceptions: accepted without effect. */
const NO_EFFECT: Record<string, string[]> = {
  clockTimeExit: ["threshold"],
  profitAction: ["threshold"],
};

/** One valid value per field, to offer it to the types that do not use it. */
const SAMPLE: Args = {
  threshold: 1,
  unit: "percent",
  expiry: "2026-01-07",
  openDate: "2026-01-05",
  clockTime: "10:01",
  trailAmount: 100,
  steps: [{ armAt: 100, stopAt: 50 }],
  spreadWidth: 20,
  contracts: 1,
  legIndex: 0,
  exitAbove: 0.3,
  exitBelow: 0.1,
};

const STOP = { type: "stopLoss", threshold: 50 };
const LEG = {
  ticker: "SPX",
  strike: 6000,
  type: "P",
  expiry: "2026-01-15",
  quantity: -1,
  entry_price: 5,
};
const DATES = { open_date: "2026-01-05", close_date: "2026-01-07" };
const ANALYZE: Args = { legs: [LEG, { ...LEG, quantity: 1 }], ...DATES, triggers: [STOP] };
const FROM_BLOCK: Args = { block_id: "b", trade_index: 0, triggers: [STOP] };
const GROUP = { label: "short", leg_indices: [0], triggers: [STOP] };
const text = (other: string): Row => ({
  other,
  missing: "changes",
  wrongType: 5,
  impossible: null,
  outOfRange: NO_RANGE,
});
const date = (other: string): Row => ({
  other,
  missing: "changes",
  wrongType: 20260105,
  impossible: "2026-02-30",
  outOfRange: "2026-1-5",
});
const clock = (field: string): Row => ({
  base: { ...ANALYZE, [field]: "10:00" },
  other: "10:01",
  missing: "changes",
  wrongType: 10,
  impossible: "25:00",
  outOfRange: "9:35",
});
const multiplier = (base: Args): Row => ({
  ...amount(20, 0),
  base: { ...base, multiplier: 10 },
  missing: "changes",
});
const policy: Row = {
  other: [{ type: "stopLoss", threshold: 400 }],
  missing: "refused",
  wrongType: "stopLoss",
  impossible: [{ type: "none" }],
  outOfRange: [{ type: "stopLoss" }],
};

const ANALYZE_ROWS: Record<string, Row> = {
  legs: {
    other: [LEG],
    missing: "refused",
    wrongType: "SPX 6000P",
    impossible: [{ ...LEG, expiry: "2026-02-30" }],
    outOfRange: [{ ...LEG, quantity: 0 }],
  },
  block_id: { ...text("c"), base: FROM_BLOCK },
  trade_index: {
    base: FROM_BLOCK,
    other: 1,
    missing: "changes",
    wrongType: "0",
    impossible: 0.5,
    outOfRange: -1,
  },
  open_date: date("2026-01-04"),
  close_date: date("2026-01-08"),
  open_time: clock("open_time"),
  close_time: clock("close_time"),
  multiplier: multiplier(ANALYZE),
  triggers: policy,
  actual_exit_timestamp: {
    base: { ...ANALYZE, actual_exit_timestamp: "2026-01-06 10:00" },
    other: "2026-01-07 10:00",
    missing: "changes",
    wrongType: 5,
    impossible: "2026-02-30 10:00",
    outOfRange: "2026-01-09 10:00",
  },
  leg_groups: {
    base: { ...ANALYZE, leg_groups: [GROUP] },
    other: [{ ...GROUP, leg_indices: [1] }],
    missing: "changes",
    wrongType: "short",
    impossible: [{ ...GROUP, leg_indices: [] }],
    outOfRange: [{ ...GROUP, leg_indices: [2] }],
  },
};
const ANALYZE_NO_EFFECT = ["format"];

const GROUP_ROWS: Record<string, Row> = {
  label: { ...text("long"), missing: "refused", outOfRange: "" },
  leg_indices: {
    other: [1],
    missing: "refused",
    wrongType: [0.5],
    impossible: [0, 0],
    outOfRange: [0, 2],
  },
  triggers: policy,
};

const BATCH: Args = { block_id: "b", candidate_policy: [STOP], format: "full" };
const BATCH_ROWS: Record<string, Row> = {
  block_id: { ...text("c"), missing: "refused" },
  strategy: { ...text("B"), base: { ...BATCH, strategy: "A" }, outOfRange: "" },
  date_range: {
    base: { ...BATCH, date_range: { from: "2026-01-01" } },
    other: { from: "2026-01-02" },
    missing: "changes",
    wrongType: "2026-01-01",
    impossible: { from: "2026-02-30" },
    outOfRange: { start: "2026-01-01" },
  },
  candidate_policy: policy,
  baseline_mode: {
    base: { ...BATCH, baseline_mode: "holdToEnd" },
    other: "actual",
    missing: "changes",
    wrongType: 1,
    impossible: "best",
    outOfRange: "",
  },
  limit: { ...amount(5, 201), base: { ...BATCH, limit: 10 }, impossible: 1.5, missing: "changes" },
  min_pl: { ...amount(2, NO_RANGE), base: { ...BATCH, min_pl: 1 }, missing: "changes" },
  max_pl: { ...amount(2, NO_RANGE), base: { ...BATCH, max_pl: 1 }, missing: "changes" },
  multiplier: multiplier(BATCH),
  format: {
    other: "summary",
    missing: "changes",
    wrongType: 1,
    impossible: "long",
    outOfRange: "",
  },
};
const BATCH_REFUSED = ["leg_groups"];

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

const sorted = (names: Iterable<string>) => [...names].sort();

test("every trigger type and field has a row", () => {
  expect(sorted(Object.keys(SAMPLE))).toEqual(
    sorted(Object.keys(triggerFields.shape).filter((name) => name !== "type")),
  );
  expect(sorted(Object.keys(TRIGGERS))).toEqual(sorted(triggerFields.shape.type.options));
  for (const [type, { fields }] of Object.entries(TRIGGERS)) {
    const use = FIELD_USE[type as keyof typeof FIELD_USE];
    expect([type, sorted([...Object.keys(fields), ...(NO_EFFECT[type] ?? [])])]).toEqual([
      type,
      sorted([...use.required, ...use.optional]),
    ]);
  }
});

test("every input of both tools has a row", () => {
  expect(sorted([...Object.keys(ANALYZE_ROWS), ...ANALYZE_NO_EFFECT])).toEqual(
    sorted(Object.keys(analyzeExitTriggersSchema.shape)),
  );
  expect(sorted([...Object.keys(BATCH_ROWS), ...BATCH_REFUSED])).toEqual(
    sorted(Object.keys(batchExitAnalysisSchema.shape)),
  );
  expect(sorted(Object.keys(GROUP_ROWS))).toEqual(sorted(Object.keys(legGroupSchema.shape)));
});

/** Runs one row: `call` turns the object that holds the field into a tool call. */
async function checkRow(
  field: string,
  row: Row,
  defaultBase: Args,
  tool: Tool,
  call: (holder: Args) => Args,
): Promise<void> {
  const base = row.base ?? defaultBase;
  const run = (holder: Args) => outcome(tool, call(holder));
  const expected = await run(base);
  expect(expected).not.toBe("refused");

  const without = { ...base };
  delete without[field];
  const missing = await run(without);
  if (row.missing === "refused") expect(["missing", missing]).toEqual(["missing", "refused"]);
  else expect(["refused", expected]).not.toContain(missing);

  for (const kind of ["other", "wrongType", "impossible", "outOfRange"] as const) {
    let value = row[kind];
    if (value === NO_RANGE) continue;
    const mayChange = kind === "other" || value instanceof Changes;
    if (value instanceof Changes) value = value.value;
    const got = await run({ ...base, [field]: value });
    if (mayChange) expect([kind, "refused", expected]).not.toContain(got);
    else expect([kind, got]).toEqual([kind, "refused"]);
  }
}

const triggerCases = Object.entries(TRIGGERS).flatMap(([type, { base, fields }]) =>
  Object.entries(fields).map(([field, row]) => ({ type, field, base, row })),
);

test.each(triggerCases)("analyze: $type $field", async ({ type, field, base, row }) => {
  await checkRow(field, row, base, "analyze_exit_triggers", (trigger) => ({
    ...ANALYZE,
    triggers: [{ type, ...trigger }],
  }));
});

test.each(triggerCases.filter((c) => !(c.type in NOT_IN_BATCH)))(
  "batch: $type $field",
  async ({ type, field, base, row }) => {
    const call = (trigger: Args) => ({ ...BATCH, candidate_policy: [{ type, ...trigger }] });
    if (type === "ditExit") {
      // Each trade's own open date replaces openDate.
      expect(await outcome("batch_exit_analysis", call(base))).toBe("refused");
      if (field === "openDate") return;
      base = { threshold: base.threshold };
    }
    if (type === "slRatioMove" && field !== "threshold") {
      // Both cancel out of a relative move: they scale the ratio that analyze reports,
      // which batch does not show, and never decide when the trigger fires.
      const expected = await outcome("batch_exit_analysis", call(row.base ?? base));
      const other = call({ ...(row.base ?? base), [field]: row.other });
      expect(await outcome("batch_exit_analysis", other)).toBe(expected);
      return;
    }
    if (field === "legIndex") {
      // A leg the trade lacks does not refuse the batch: the trade is listed as skipped.
      const { skippedTrades, perTrade } = JSON.parse(
        await outcome("batch_exit_analysis", call({ ...row.base, legIndex: row.outOfRange })),
      )[2];
      expect([skippedTrades.length, perTrade.length]).toEqual([1, 0]);
      row = { ...row, outOfRange: NO_RANGE };
    }
    await checkRow(field, row, base, "batch_exit_analysis", call);
  },
);

test.each(Object.keys(NOT_IN_BATCH))("batch refuses %s", async (type) => {
  const trigger = { type, ...TRIGGERS[type].base };
  expect(await outcome("batch_exit_analysis", { ...BATCH, candidate_policy: [trigger] })).toBe(
    "refused",
  );
});

test.each(Object.keys(TRIGGERS))("%s refuses every field it does not use", async (type) => {
  const { base, fields } = TRIGGERS[type];
  const call = (extra: Args) =>
    outcome("analyze_exit_triggers", { ...ANALYZE, triggers: [{ type, ...base, ...extra }] });
  const expected = await call({});
  for (const [field, value] of Object.entries(SAMPLE)) {
    if (field in fields) continue;
    const want = NO_EFFECT[type]?.includes(field) ? expected : "refused";
    expect([field, await call({ [field]: value })]).toEqual([field, want]);
  }
  // The other named exception: the default unit is accepted everywhere.
  expect(await call({ unit: "dollar" })).toBe(expected);
  expect(await call({ exit_above: 0.3 })).toBe("refused");
});

test.each(Object.entries(ANALYZE_ROWS))("analyze: input %s", async (field, row) => {
  await checkRow(field, row, ANALYZE, "analyze_exit_triggers", (args) => args);
});
test.each(Object.entries(GROUP_ROWS))("analyze: leg group %s", async (field, row) => {
  await checkRow(field, row, GROUP, "analyze_exit_triggers", (group) => ({
    ...ANALYZE,
    leg_groups: [group],
  }));
});
test.each(Object.entries(BATCH_ROWS))("batch: input %s", async (field, row) => {
  await checkRow(field, row, BATCH, "batch_exit_analysis", (args) => args);
});

test("format has no effect in analyze, and leg_groups is refused in batch", async () => {
  expect(await outcome("analyze_exit_triggers", { ...ANALYZE, format: "full" })).toBe(
    await outcome("analyze_exit_triggers", ANALYZE),
  );
  for (const leg_groups of [[GROUP], [], null, "x"]) {
    expect(await outcome("batch_exit_analysis", { ...BATCH, leg_groups })).toBe("refused");
  }
});

test("a call that this position cannot answer is refused", async () => {
  const group = (leg_indices: number[], trigger: Args) => ({
    ...ANALYZE,
    leg_groups: [{ label: "g", leg_indices, triggers: [trigger] }],
  });
  const ratio = { type: "slRatioThreshold", threshold: 0.4, spreadWidth: 20 };
  expect(await outcome("analyze_exit_triggers", group([0], ratio))).not.toBe("refused");
  expect(await outcome("analyze_exit_triggers", group([1], ratio))).toBe("refused");
  const leg = { type: "perLegDelta", legIndex: 0, exitAbove: 0.3 };
  expect(await outcome("analyze_exit_triggers", group([1], leg))).toBe("refused");
  expect(await outcome("analyze_exit_triggers", { ...ANALYZE, leg_groups: [GROUP, GROUP] })).toBe(
    "refused",
  );
  // Dates are for explicit legs; a block trade has its own.
  expect(await outcome("analyze_exit_triggers", { ...FROM_BLOCK, ...DATES })).toBe("refused");
});
