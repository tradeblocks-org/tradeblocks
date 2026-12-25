import { describe, it, expect } from "@jest/globals";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { serializeStatements } from "../../src/db/serialize-connection.ts";

describe("statements on a shared connection", () => {
  it("never overlap, also after one fails", async () => {
    let running = 0;
    const seen: string[] = [];
    const work = async (label: string) => {
      expect(++running).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      seen.push(label);
      if (label === "bad") throw new Error("bad");
    };
    const fake = {
      run: (sql: string) => work(sql),
      prepare: (sql: string) => work(sql),
      extractStatements: async (sql: string) => {
        await work(sql);
        return { prepare: (index: number) => work(`${sql}:${index}`) };
      },
    } as unknown as DuckDBConnection;
    const conn = serializeStatements(fake);

    const extracted = conn.extractStatements("x");
    const results = await Promise.allSettled([
      extracted.then((statements) => statements.prepare(0)),
      conn.run("bad"),
      conn.prepare("p"),
      conn.run("after"),
    ]);

    expect(results.map((r) => r.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect(seen).toHaveLength(5);
  });

  it("keeps prepared statements working beside other statements", async () => {
    const instance = await DuckDBInstance.create(":memory:", { threads: "4" });
    const conn = serializeStatements(await instance.connect());
    try {
      await conn.run("CREATE TABLE t AS SELECT range AS a FROM range(2000)");
      let done = false;
      const beside = async (work: () => Promise<unknown>) => {
        while (!done) await work();
      };
      const others = [
        beside(() => conn.run("SELECT 1")),
        beside(async () => {
          const prepared = await (await conn.extractStatements("SELECT 1")).prepare(0);
          prepared.destroySync();
        }),
      ];
      const stop = Date.now() + 3000;
      while (Date.now() < stop) {
        const reader = await conn.runAndReadAll("SELECT count(*) FROM t WHERE a >= $1", [0]);
        expect(Number(reader.getRows()[0][0])).toBe(2000);
      }
      done = true;
      await Promise.all(others);
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  }, 30_000);
});
