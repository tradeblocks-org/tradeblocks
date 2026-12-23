/** Which trades batch_exit_analysis selects, on an in-memory database. */
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import {
  batchExitAnalysisSchema,
  handleBatchExitAnalysis,
} from "../../src/tools/batch-exit-analysis.ts";

let db: DuckDBInstance;
let conn: DuckDBConnection;

beforeEach(async () => {
  db = await DuckDBInstance.create(":memory:");
  conn = await db.connect();
  await conn.run("CREATE SCHEMA trades");
  await conn.run(`CREATE TABLE trades.trade_data (
    block_id VARCHAR, date_opened DATE, pl DOUBLE, strategy VARCHAR, legs VARCHAR,
    premium DOUBLE, date_closed DATE, ticker VARCHAR, num_contracts INTEGER,
    time_closed VARCHAR, time_opened VARCHAR)`);
  // No legs: every selected trade fails its replay and is listed in skippedTrades.
  await conn.run(`INSERT INTO trades.trade_data (block_id, date_opened, pl, strategy) VALUES
    ('mine', '2025-01-01', -50, 'Put Spread'),
    ('mine', '2025-01-02', 0, 'Iron Condor'),
    ('mine', '2025-01-03', 50, 'O''Neil 50% Put'),
    ('other', '2025-01-02', 0, 'Put Spread')`);
});
afterEach(() => {
  conn.closeSync();
  db.closeSync();
});

const input = (extra: Record<string, unknown>) => ({
  block_id: "mine",
  candidate_policy: [],
  ...extra,
});
/** Calls the handler as the server does after its input validation. */
async function selected(extra: Record<string, unknown>): Promise<string[]> {
  const params = { ...batchExitAnalysisSchema.parse(input({})), ...extra };
  const result = await handleBatchExitAnalysis(params as never, "/unused", {} as never, conn);
  return (result.skippedTrades ?? []).map((t) => t.dateOpened).sort();
}
const D1 = "2025-01-01";
const D2 = "2025-01-02";
const D3 = "2025-01-03";

test("filters by inclusive date range, strategy, P&L and limit", async () => {
  expect(await selected({})).toEqual([D1, D2, D3]);
  expect(await selected({ date_range: { from: D2 } })).toEqual([D2, D3]);
  expect(await selected({ date_range: { to: D2 } })).toEqual([D1, D2]);
  expect(await selected({ date_range: { from: D2, to: D2 } })).toEqual([D2]);
  expect(await selected({ strategy: "put" })).toEqual([D1, D3]);
  expect(await selected({ strategy: "O'Neil 50%" })).toEqual([D3]);
  expect(await selected({ min_pl: 0 })).toEqual([D2, D3]);
  expect(await selected({ min_pl: -50, max_pl: 0, date_range: { from: D1, to: D3 } })).toEqual([
    D1,
    D2,
  ]);
  expect(await selected({ limit: 1 })).toEqual([D3]);
  expect(await selected({ block_id: "other" })).toEqual([D2]);
});

test("accepts only calendar dates in date_range", () => {
  const parse = (date_range: unknown) =>
    batchExitAnalysisSchema.safeParse(input({ date_range })).success;
  expect(parse({ from: D1, to: D3 })).toBe(true);
  expect(parse({})).toBe(true);
  for (const value of ["", "2025-1-1", "2025-02-30", "2025-01-01T00:00", "yesterday", "it's"]) {
    expect(parse({ from: value })).toBe(false);
    expect(parse({ to: value })).toBe(false);
  }
});

test("matches filter values literally", async () => {
  expect(await selected({ block_id: "it's" })).toEqual([]);
  expect(await selected({ strategy: "it's" })).toEqual([]);
  await expect(selected({ date_range: { from: "it's" } })).rejects.toThrow(/Conversion Error/);
  await expect(selected({ date_range: { to: "it's" } })).rejects.toThrow(/Conversion Error/);
});
