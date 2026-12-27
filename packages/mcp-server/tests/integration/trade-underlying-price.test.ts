/**
 * trades.trade_data keeps the underlying's price at entry and exit (the trade log's
 * Opening Price / Closing Price), also for blocks synced before the columns existed.
 */
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "@jest/globals";
import {
  closeConnection,
  getConnection,
  syncAllBlocks,
  upgradeToReadWrite,
} from "../../src/test-exports.ts";

const HEADER =
  "Date Opened,Time Opened,Date Closed,Time Closed,Opening Price,Closing Price,Legs,Premium,No. of Contracts,P/L,Strategy";
let root = "";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "tb-underlying-price-"));
});
afterEach(async () => {
  await closeConnection();
  await fs.rm(root, { recursive: true, force: true });
});

async function block(header: string, rows: string[]) {
  await fs.mkdir(path.join(root, "b"), { recursive: true });
  await fs.writeFile(path.join(root, "b", "tradelog.csv"), [header, ...rows].join("\n") + "\n");
}
async function sync() {
  await upgradeToReadWrite(root);
  expect((await syncAllBlocks(root)).errors).toEqual([]);
}
async function prices() {
  const conn = await getConnection(root);
  const reader = await conn.runAndReadAll(
    "SELECT underlying_price_opened, underlying_price_closed FROM trades.trade_data WHERE block_id = 'b' ORDER BY date_opened",
  );
  return reader.getRows();
}

test("stores both prices, and null where the log has none", async () => {
  await block(HEADER, [
    "2024-01-02,09:35:00,2024-01-02,15:30:00,4745.20,4742.83,1 Jan 2 4700 P STO 2.50,250,1,200,S",
    '2024-01-03,09:35:00,2024-01-03,15:30:00,"4,725.07",4704.81,1 Jan 3 4690 P STO 2.50,250,1,200,S',
    "2024-01-04,09:35:00,,,4697.42,,1 Jan 4 4650 P STO 2.50,250,1,0,S",
    "2024-01-05,09:35:00,2024-01-05,15:30:00,0,0,1 Jan 5 4650 P STO 2.50,250,1,200,S",
  ]);
  await sync();
  expect(await prices()).toEqual([
    [4745.2, 4742.83],
    [4725.07, 4704.81],
    [4697.42, null],
    [null, null],
  ]);
});

test("a log without the columns still syncs", async () => {
  await block(HEADER.replace("Opening Price,Closing Price,", ""), [
    "2024-01-02,09:35:00,2024-01-02,15:30:00,1 Jan 2 4700 P STO 2.50,250,1,200,S",
  ]);
  await sync();
  expect(await prices()).toEqual([[null, null]]);
});

test("a block synced before the columns existed gets them from its CSV on the next sync", async () => {
  await block(HEADER, [
    "2024-01-02,09:35:00,2024-01-02,15:30:00,4745.20,4742.83,1 Jan 2 4700 P STO 2.50,250,1,200,S",
  ]);
  await sync();
  const conn = await upgradeToReadWrite(root);
  // the state an earlier version leaves behind: no columns, the hash of the parser before
  await conn.run("ALTER TABLE trades.trade_data DROP COLUMN underlying_price_opened");
  await conn.run("ALTER TABLE trades.trade_data DROP COLUMN underlying_price_closed");
  await conn.run(
    "UPDATE trades._sync_metadata SET tradelog_hash = regexp_replace(tradelog_hash, ':v[0-9]+$', ':v6')",
  );
  await closeConnection();
  await sync();
  expect(await prices()).toEqual([[4745.2, 4742.83]]);
});
