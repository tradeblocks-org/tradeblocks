/**
 * Opening market.duckdb: only a proven damaged file is set aside, and nothing is
 * ever deleted. Made-up databases only.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import * as fs from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  closeConnection,
  getReadOnlyConnection,
  openMarketOnlyConnection,
} from "../../src/db/connection.ts";

async function makeDb(path: string): Promise<void> {
  const instance = await DuckDBInstance.create(path);
  const conn = await instance.connect();
  await conn.run("CREATE TABLE kept AS SELECT range AS a FROM range(5000)");
  conn.closeSync();
  instance.closeSync();
}

// A changed byte inside the header block fails DuckDB's block checksum.
function damage(path: string): void {
  const bytes = fs.readFileSync(path);
  bytes[200] ^= 0xff;
  fs.writeFileSync(path, bytes);
}

describe.each(["read_write", "read_only"] as const)("market.duckdb open errors, %s", (mode) => {
  let root: string;
  let dataDir: string;
  let marketDb: string;
  const savedEnv = process.env.MARKET_DB_PATH;

  // The folder name holds every word the old check matched; DuckDB repeats the
  // path in its messages.
  beforeEach(() => {
    delete process.env.MARKET_DB_PATH;
    root = fs.mkdtempSync(join(tmpdir(), "market-open-"));
    dataDir = join(root, "corrupt Invalid cannot open");
    fs.mkdirSync(dataDir);
    marketDb = join(dataDir, "market.duckdb");
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    await closeConnection();
    jest.restoreAllMocks();
    if (savedEnv === undefined) delete process.env.MARKET_DB_PATH;
    else process.env.MARKET_DB_PATH = savedEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function open(): Promise<void> {
    if (mode === "read_write") {
      await (await openMarketOnlyConnection(dataDir)).close();
    } else {
      // The read-only open needs an analytics database beside it.
      const analytics = join(dataDir, "analytics.duckdb");
      if (!fs.existsSync(analytics)) await makeDb(analytics);
      await getReadOnlyConnection(dataDir);
    }
  }

  const files = () => fs.readdirSync(dataDir).filter((name) => name.startsWith("market.duckdb"));

  async function expectReportedAndKept(message: RegExp): Promise<void> {
    const before = fs.readFileSync(marketDb);
    await expect(open()).rejects.toThrow(message);
    fs.chmodSync(marketDb, 0o600);
    expect(files()).toEqual(["market.duckdb"]);
    expect(fs.readFileSync(marketDb).equals(before)).toBe(true);
  }

  // Root ignores file permissions.
  const unlessRoot = process.getuid?.() === 0 ? it.skip : it;

  unlessRoot("reports a missing permission and keeps the file", async () => {
    await makeDb(marketDb);
    const before = fs.readFileSync(marketDb);
    fs.chmodSync(marketDb, 0o000);
    await expect(open()).rejects.toThrow(/Cannot open file .*Permission denied/);
    fs.chmodSync(marketDb, 0o600);
    expect(files()).toEqual(["market.duckdb"]);
    expect(fs.readFileSync(marketDb).equals(before)).toBe(true);
  });

  it("reports a file that is not a DuckDB database and keeps it", async () => {
    fs.writeFileSync(marketDb, Buffer.alloc(50_000, 7));
    await expectReportedAndKept(/not a valid DuckDB database file/);
  });

  it("reports a cut-off file and keeps it", async () => {
    await makeDb(marketDb);
    fs.truncateSync(marketDb, 100);
    await expectReportedAndKept(/Could not read enough bytes/);
  });

  it("handles a failed block checksum", async () => {
    await makeDb(marketDb);
    damage(marketDb);
    const damaged = fs.readFileSync(marketDb);

    if (mode === "read_only") {
      await expectReportedAndKept(/Corrupt database file: computed checksum/);
      return;
    }
    await open();
    const aside = files().filter((name) => name.startsWith("market.duckdb.damaged-"));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(join(dataDir, aside[0])).equals(damaged)).toBe(true);
    expect(files()).toContain("market.duckdb");
  });
});
