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
  getConnection,
  getReadOnlyConnection,
  openMarketOnlyConnection,
} from "../../src/db/connection.ts";
import { attachBacktestsDb } from "../../src/db/backtest-schemas.ts";
import { setAside } from "../../src/db/attach-database.ts";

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

describe("backtests.duckdb and analytics.duckdb open errors", () => {
  let root: string;
  let dir: string;
  const savedEnv = process.env.MARKET_DB_PATH;

  beforeEach(() => {
    delete process.env.MARKET_DB_PATH;
    root = fs.mkdtempSync(join(tmpdir(), "side-open-"));
    dir = join(root, "corrupt Invalid cannot open");
    fs.mkdirSync(dir);
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    await closeConnection();
    jest.restoreAllMocks();
    if (savedEnv === undefined) delete process.env.MARKET_DB_PATH;
    else process.env.MARKET_DB_PATH = savedEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function attachBacktests(mode: "read_write" | "read_only"): Promise<void> {
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      await attachBacktestsDb(conn, join(dir, "backtests.duckdb"), mode);
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  }

  it.each(["read_write", "read_only"] as const)(
    "keeps a backtests file that is not a database, %s",
    async (mode) => {
      const file = join(dir, "backtests.duckdb");
      fs.writeFileSync(file, Buffer.alloc(50_000, 7));
      await expect(attachBacktests(mode)).rejects.toThrow(/not a valid DuckDB database file/);
      expect(fs.readdirSync(dir)).toEqual(["backtests.duckdb"]);
      expect(fs.statSync(file).size).toBe(50_000);
    },
  );

  it("keeps a damaged backtests file in read-only mode", async () => {
    const file = join(dir, "backtests.duckdb");
    await makeDb(file);
    damage(file);
    await expect(attachBacktests("read_only")).rejects.toThrow(/computed checksum/);
    expect(fs.readdirSync(dir)).toEqual(["backtests.duckdb"]);
  });

  it("sets a damaged backtests file and its WAL aside in read-write mode", async () => {
    const file = join(dir, "backtests.duckdb");
    await makeDb(file);
    damage(file);
    fs.writeFileSync(`${file}.wal`, "old wal");
    const damaged = fs.readFileSync(file);
    await attachBacktests("read_write");
    const aside = fs.readdirSync(dir).find((name) => /damaged-[0-9TZ-]+$/.test(name))!;
    expect(fs.readFileSync(join(dir, aside)).equals(damaged)).toBe(true);
    expect(fs.readFileSync(join(dir, `${aside}.wal`), "utf8")).toBe("old wal");
  });

  // A folder already sitting at a file's new name makes that rename fail.
  it.each([
    ["WAL", ".wal", /WAL could not be moved, so both files were left in place/],
    ["database", "", /it could not be moved: .*Both files were left in place/],
  ])("leaves both files when the %s cannot be moved", async (_name, suffix, message) => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout"] });
    jest.setSystemTime(new Date("2026-01-02T03:04:05.006Z"));
    try {
      const file = join(dir, "backtests.duckdb");
      await makeDb(file);
      damage(file);
      fs.writeFileSync(`${file}.wal`, "old wal");
      const damaged = fs.readFileSync(file);
      fs.mkdirSync(`${file}.damaged-2026-01-02T03-04-05-006Z${suffix}`);
      await expect(attachBacktests("read_write")).rejects.toThrow(message);
      expect(fs.readFileSync(file).equals(damaged)).toBe(true);
      expect(fs.readFileSync(`${file}.wal`, "utf8")).toBe("old wal");
      expect(fs.readdirSync(dir)).toHaveLength(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it("moves the WAL before the database", async () => {
    const file = join(dir, "backtests.duckdb");
    const moved: string[] = [];
    await setAside(file, async (from) => {
      moved.push(String(from));
    });
    expect(moved).toEqual([`${file}.wal`, file]);
  });

  it("says where each file is when the WAL cannot be put back", async () => {
    const file = join(dir, "backtests.duckdb");
    let calls = 0;
    const failure = await setAside(file, async () => {
      if (++calls > 1) throw new Error(`refused ${calls}`);
    }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(failure).toContain("refused 2");
    expect(failure).toContain("refused 3");
    expect(failure).toContain(`The database is at ${file} and its WAL is at ${file}.damaged-`);
    expect(failure).toContain(`put the WAL back at ${file}.wal`);
  });

  it("advises moving a damaged analytics database aside, not deleting it", async () => {
    const file = join(dir, "analytics.duckdb");
    await makeDb(file);
    damage(file);
    const damaged = fs.readFileSync(file);
    await expect(getConnection(dir)).rejects.toThrow(
      /analytics\.duckdb is damaged\. Move it aside, together with .*analytics\.duckdb\.wal if that exists/,
    );
    expect(fs.readFileSync(file).equals(damaged)).toBe(true);
  });

  it("does not blame analytics.duckdb for a market database error", async () => {
    fs.writeFileSync(join(dir, "market.duckdb"), Buffer.alloc(50_000, 7));
    const error = await getConnection(dir).then(
      () => null,
      (failure: Error) => failure.message,
    );
    expect(error).toMatch(/Failed to attach market\.duckdb/);
    expect(error).not.toMatch(/damaged|corrupted|delete/);
  });
});
