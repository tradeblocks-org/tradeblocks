/**
 * One statement at a time on a shared connection.
 *
 * Tool calls in one process share a DuckDB connection. With `@duckdb/node-api`, a
 * prepared statement that is executing fails ("Failed to execute prepared
 * statement") if another statement is run or prepared on the same connection
 * meanwhile. This queues every such call behind the one before it.
 */
import type { DuckDBConnection } from "@duckdb/node-api";

export function serializeStatements(conn: DuckDBConnection): DuckDBConnection {
  // The driver's methods call one another through `this`. Running them on an
  // unqueued view of the same connection keeps them from waiting on themselves.
  const unqueued = Object.assign(
    Object.create(Object.getPrototypeOf(conn)),
    conn,
  ) as DuckDBConnection;
  let tail: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work);
    tail = result.catch(() => undefined);
    return result;
  };

  conn.run = (...args) => inTurn(() => unqueued.run(...args));
  conn.prepare = (sql) => inTurn(() => unqueued.prepare(sql));
  conn.extractStatements = async (sql) => {
    const extracted = await inTurn(() => unqueued.extractStatements(sql));
    const prepare = extracted.prepare.bind(extracted);
    extracted.prepare = (index) => inTurn(() => prepare(index));
    return extracted;
  };
  return conn;
}
