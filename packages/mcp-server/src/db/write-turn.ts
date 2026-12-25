let writeQueue: Promise<unknown> = Promise.resolve();

/**
 * Run writes that use a transaction one after the other. Calls in one process share the
 * read-write connection, and DuckDB allows one transaction per connection. Not reentrant.
 */
export function withWriteTurn<T>(work: () => Promise<T>): Promise<T> {
  const turn = writeQueue.then(work);
  writeQueue = turn.catch(() => undefined);
  return turn;
}
