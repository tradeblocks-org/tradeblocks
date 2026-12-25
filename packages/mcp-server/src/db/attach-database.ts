/**
 * Attach a side database (market.duckdb, backtests.duckdb). The file is never
 * deleted. In read-write mode a file that fails DuckDB's block checksum is renamed
 * aside and a new one is created; every other error is thrown and the file stays.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import * as fs from "node:fs/promises";
import * as path from "node:path";

// Anchored at the start: DuckDB repeats the file's path in its messages, so a
// word found anywhere in the text proves nothing about the file.
const DAMAGED_DATABASE = /^(?:Error: )?IO Error: Corrupt database file: computed checksum /;

export function isDamagedDatabaseError(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message ?? error;
  return DAMAGED_DATABASE.test(String(message));
}

/**
 * Rename a damaged database and its WAL, both or neither. Returns the new path.
 * The WAL goes first: a crash in between must not leave it where a new database
 * would be created, because DuckDB deletes a WAL it finds without its database.
 * Exported, with `rename` replaceable, for tests.
 */
export async function setAside(dbPath: string, rename = fs.rename): Promise<string> {
  const aside = `${dbPath}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const wal = `${dbPath}.wal`;
  const asideWal = `${aside}.wal`;
  let movedWal = true;
  try {
    await rename(wal, asideWal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `${dbPath} is damaged, but its WAL could not be moved, so both files were left in place: ${String(error)}`,
      );
    }
    movedWal = false;
  }
  try {
    await rename(dbPath, aside);
  } catch (error) {
    const failed = `${dbPath} is damaged, but it could not be moved: ${String(error)}.`;
    if (!movedWal) throw new Error(`${failed} It was left in place.`);
    try {
      await rename(asideWal, wal);
    } catch (restoreError) {
      throw new Error(
        `${failed} Its WAL could not be moved back either: ${String(restoreError)}. ` +
          `The database is at ${dbPath} and its WAL is at ${asideWal}. Keep both, and put the ` +
          `WAL back at ${wal} before opening the database.`,
      );
    }
    throw new Error(`${failed} Both files were left in place.`);
  }
  return aside;
}

export async function attachDatabase(
  conn: DuckDBConnection,
  dbPath: string,
  alias: "market" | "backtests",
  mode: "read_write" | "read_only",
): Promise<void> {
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  const readOnlyClause = mode === "read_only" ? " (READ_ONLY)" : "";
  const attach = `ATTACH '${dbPath.replace(/'/g, "''")}' AS ${alias}${readOnlyClause}`;
  try {
    await conn.run(attach);
  } catch (error) {
    if (mode !== "read_write" || !isDamagedDatabaseError(error)) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to attach ${alias}.duckdb at ${dbPath}: ${msg}`);
    }
    const aside = await setAside(dbPath);
    console.error(`${alias}.duckdb at ${dbPath} is damaged. Kept as ${aside}; creating a new one.`);
    await conn.run(attach);
  }
}
