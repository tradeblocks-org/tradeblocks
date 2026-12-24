/**
 * Tool calls at the same time in one server process share one DuckDB handle. A client
 * that sends two block tools together (as Claude does) used to break it: one call's
 * upgrade or downgrade closed the handle under the other. Two calls gave bad_weak_ptr
 * and "Unique file handle conflict" and recreated market.duckdb; three killed the process.
 */
import { cpSync, mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  closeConnection,
  downgradeToReadOnly,
  getConnection,
  getConnectionMode,
  upgradeToReadWrite,
  withConnectionLease,
} from "../../src/db/connection.ts";
import { registerBlockTools } from "../../src/tools/blocks/index.ts";
import { registerSQLTools } from "../../src/tools/sql.ts";
import { leaseToolHandlers } from "../../src/tools/middleware/connection-lease.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "../fixtures");

describe("tool calls at the same time", () => {
  let dir: string;
  let client: Client;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "concurrent-tools-"));
    for (const id of ["one", "two", "three"]) {
      cpSync(join(fixtures, "marginal-test-block"), join(dir, id), { recursive: true });
    }
    await getConnection(dir);
    const server = new McpServer({ name: "concurrent", version: "1.0.0" });
    const leased = leaseToolHandlers(server);
    registerBlockTools(leased, dir);
    registerSQLTools(leased, dir);
    client = new Client({ name: "concurrent-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
  });

  afterEach(async () => {
    await client.close();
    await closeConnection();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0].text;
    return { failed: r.isError === true || /^Error|Binder Error|bad_weak_ptr/.test(text), text };
  };
  const failures = (results: { failed: boolean; text: string }[]) =>
    results.filter((r) => r.failed).map((r) => r.text.slice(0, 200));

  it("block tools and queries all answer, also while blocks sync for the first time", async () => {
    const market = statSync(join(dir, "market.duckdb")).ino;
    for (let round = 0; round < 5; round++) {
      const results = await Promise.all([
        call("get_statistics", { blockId: "one" }),
        call("run_sql", { query: "SELECT COUNT(*) AS n FROM trades.trade_data" }),
        call("get_statistics", { blockId: "two" }),
        call("list_blocks", {}),
        call("get_statistics", { blockId: "three" }),
        call("run_sql", { query: "SELECT 1 AS x" }),
      ]);
      expect(failures(results)).toEqual([]);
    }
    expect(statSync(join(dir, "market.duckdb")).ino).toBe(market);
  }, 60_000);

  it("a confirmed mutation runs alone and leaves an unrestricted handle", async () => {
    await call("list_blocks", {});
    const results = await Promise.all([
      call("get_statistics", { blockId: "one" }),
      call("run_sql", {
        query: "DELETE FROM trades.trade_data WHERE block_id = 'none'",
        confirm: true,
      }),
      call("get_statistics", { blockId: "two" }),
    ]);
    expect(failures(results)).toEqual([]);
    expect(results[1].text).toContain("DELETE completed");
    expect(failures([await call("get_statistics", { blockId: "three" })])).toEqual([]);
  }, 60_000);

  it("an upgrade waits until a call that reads has finished", async () => {
    const order: string[] = [];
    let finishRead!: () => void;
    const readDone = new Promise<void>((resolve) => (finishRead = resolve));
    const reader = withConnectionLease(async () => {
      const conn = await getConnection(dir);
      await readDone;
      await conn.runAndReadAll("SELECT COUNT(*) FROM trades.trade_data");
      order.push("read");
    });
    const writer = withConnectionLease(async () => {
      await upgradeToReadWrite(dir);
      order.push("write");
      await downgradeToReadOnly(dir);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(order).toEqual([]);
    finishRead();
    await Promise.all([reader, writer]);
    expect(order).toEqual(["read", "write"]);
    expect(getConnectionMode()).toBe("read_only");
  }, 60_000);
});
