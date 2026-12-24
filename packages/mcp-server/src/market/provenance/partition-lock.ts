/**
 * The one lock for a market partition file, shared by every writer of it.
 *
 * A writer publishes a uniquely named claim directory, takes the next ticket
 * and waits until no earlier claim is left. A claim whose process is provably
 * gone is moved aside after `staleLockMs`; anything ambiguous blocks.
 *
 * Claims live beside the market folder, never inside it: that folder may be
 * synced to other machines, where a copied claim would look like a foreign
 * writer that can never be proven dead.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { hostname } from "node:os";
import * as path from "node:path";
import {
  addressCanonicalJson,
  canonicalJsonBytes,
  parseCanonicalJsonAddress,
} from "./canonical-json.ts";
import { DurableDirectories, syncDirectory } from "./durable-directory.ts";

/** Data writers hold the lock for a whole merge, which takes minutes on a dense day. */
export const DATA_WRITER_LOCK_WAIT_MS = 15 * 60_000;

export interface PartitionLockIdentity {
  dataset: string;
  partition: Record<string, string>;
}

export interface PartitionLockOptions {
  /** A provably dead local claim is recoverable after this age. Defaults to 30 seconds. */
  staleLockMs?: number;
  /** Maximum time to wait for an earlier or ambiguous claim. Defaults to 5 seconds. */
  lockWaitMs?: number;
  /** Reuse a caller's record of directories already made durable. */
  directories?: DurableDirectories;
  /** @internal Test-only crash-boundary hook. */
  beforeRelease?: () => void | Promise<void>;
}

interface HeldLock {
  key: string;
  active: boolean;
}

// On globalThis because tsup duplicates this module across bundles; a nested
// call through another bundle's copy would otherwise wait for its own caller.
const HELD_LOCKS_KEY = Symbol.for("tradeblocks.market-data.held-partition-locks");
type HeldLocksSlot = { [HELD_LOCKS_KEY]?: AsyncLocalStorage<readonly HeldLock[]> };
const heldLocks = ((globalThis as HeldLocksSlot)[HELD_LOCKS_KEY] ??= new AsyncLocalStorage<
  readonly HeldLock[]
>());

/**
 * The lock folder of a market folder: its real path plus `.locks`. Resolving
 * links first gives every process that opens the same folder the same locks.
 */
export async function partitionLocksRoot(marketRoot: string): Promise<string> {
  return `${await fs.realpath(marketRoot)}.locks`;
}

/** Stable file-name-safe name of a partition, shared by its lock, events and head. */
export function partitionIdentityDigest(identity: PartitionLockIdentity): string {
  return parseCanonicalJsonAddress(
    addressCanonicalJson({
      kind: "tradeblocks.market-data.partition-identity",
      version: 1,
      dataset: identity.dataset,
      partition: identity.partition,
    }),
  );
}

interface PartitionLockOwner {
  kind: "tradeblocks.market-data.partition-lock-owner";
  version: 1;
  token: string;
  pid: number;
  hostname: string;
  bootId: string;
  createdAtMs: number;
}

interface PartitionLockTicket {
  kind: "tradeblocks.market-data.partition-lock-ticket";
  version: 1;
  token: string;
  number: number;
}

const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CURRENT_HOSTNAME = hostname();
const CURRENT_BOOT_ID = (() => {
  try {
    const value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return value.length > 0 ? value : "unavailable";
  } catch {
    return "unavailable";
  }
})();

function attachPartitionLockCleanupError(primary: unknown, cleanup: unknown): unknown {
  if (primary instanceof Error) {
    try {
      Object.defineProperty(primary, "cleanupError", {
        value: cleanup,
        enumerable: false,
        configurable: true,
      });
      return primary;
    } catch {
      // A frozen/custom Error cannot carry the attachment; preserve both
      // failures without discarding the operation error.
    }
  }
  return new AggregateError(
    [primary, cleanup],
    "Partition operation failed and its lock claim could not be released",
    { cause: primary },
  );
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readCanonicalFile<T>(filePath: string): Promise<T | null> {
  try {
    const bytes = await fs.readFile(filePath);
    const value = JSON.parse(bytes.toString("utf8")) as T;
    if (!canonicalJsonBytes(value).equals(bytes)) return null;
    return value;
  } catch {
    return null;
  }
}

function validOwner(owner: PartitionLockOwner | null, token: string): owner is PartitionLockOwner {
  return Boolean(
    owner &&
    owner.kind === "tradeblocks.market-data.partition-lock-owner" &&
    owner.version === 1 &&
    owner.token === token &&
    TOKEN_RE.test(owner.token) &&
    Number.isSafeInteger(owner.pid) &&
    owner.pid > 0 &&
    typeof owner.hostname === "string" &&
    owner.hostname.length > 0 &&
    typeof owner.bootId === "string" &&
    owner.bootId.length > 0 &&
    Number.isSafeInteger(owner.createdAtMs) &&
    owner.createdAtMs >= 0,
  );
}

function validTicket(
  ticket: PartitionLockTicket | null,
  token: string,
): ticket is PartitionLockTicket {
  return Boolean(
    ticket &&
    ticket.kind === "tradeblocks.market-data.partition-lock-ticket" &&
    ticket.version === 1 &&
    ticket.token === token &&
    Number.isSafeInteger(ticket.number) &&
    ticket.number >= 1,
  );
}

function ownerProvablyDead(owner: PartitionLockOwner): boolean {
  // A different host is intrinsically ambiguous; never steal it. A different
  // boot generation on this host is conclusive evidence that the process is
  // gone. Otherwise use the local PID liveness probe.
  if (owner.hostname !== CURRENT_HOSTNAME) return false;
  if (
    owner.bootId !== "unavailable" &&
    CURRENT_BOOT_ID !== "unavailable" &&
    owner.bootId !== CURRENT_BOOT_ID
  ) {
    return true;
  }
  return !isProcessAlive(owner.pid);
}

async function recoverClaim(
  claimsDir: string,
  token: string,
  staleLockMs: number,
  directories: DurableDirectories,
): Promise<boolean> {
  if (!TOKEN_RE.test(token)) return false;
  const claimPath = path.join(claimsDir, token);
  let claimStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    claimStat = await fs.stat(claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  const owner = await readCanonicalFile<PartitionLockOwner>(path.join(claimPath, "owner.json"));
  // A malformed owner is ambiguous, even when old. Only a complete claim
  // with conclusive same-host generation/process evidence is recoverable.
  if (!validOwner(owner, token)) return false;
  const createdAtMs = owner.createdAtMs;
  if (Date.now() - createdAtMs < staleLockMs) return false;
  if (!ownerProvablyDead(owner)) return false;

  // Claim paths are unique generations and never reused. Recovery therefore
  // moves only the exact observed token path, never a constant path that a
  // replacement owner could have acquired (the usual stale-lock ABA race).
  const quarantineDir = path.join(path.dirname(claimsDir), "quarantine");
  await directories.ensure(quarantineDir);
  const quarantinePath = path.join(
    quarantineDir,
    `${token}-${claimStat.ino}-${Math.floor(claimStat.birthtimeMs)}`,
  );
  try {
    await fs.rename(claimPath, quarantinePath);
    await syncDirectory(claimsDir);
    await syncDirectory(quarantineDir);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EEXIST" || code === "ENOTEMPTY") return false;
    throw error;
  }
}

async function publishClaim(claimsDir: string, token: string): Promise<string> {
  const owner: PartitionLockOwner = {
    kind: "tradeblocks.market-data.partition-lock-owner",
    version: 1,
    token,
    pid: process.pid,
    hostname: CURRENT_HOSTNAME,
    bootId: CURRENT_BOOT_ID,
    createdAtMs: Date.now(),
  };
  const publishingPath = path.join(claimsDir, `.publishing-${token}`);
  const claimPath = path.join(claimsDir, token);
  await fs.mkdir(publishingPath);
  try {
    const ownerHandle = await fs.open(path.join(publishingPath, "owner.json"), "wx", 0o444);
    try {
      await ownerHandle.writeFile(canonicalJsonBytes(owner));
      await ownerHandle.sync();
    } finally {
      await ownerHandle.close();
    }
    await syncDirectory(publishingPath);
    await fs.rename(publishingPath, claimPath);
    await syncDirectory(claimsDir);
    return claimPath;
  } catch (error) {
    await fs.rm(publishingPath, { recursive: true, force: true });
    throw error;
  }
}

async function assignTicket(claimsDir: string, claimPath: string, token: string): Promise<number> {
  let maximum = 0;
  for (const entry of await fs.readdir(claimsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !TOKEN_RE.test(entry.name)) continue;
    const ticket = await readCanonicalFile<PartitionLockTicket>(
      path.join(claimsDir, entry.name, "ticket.json"),
    );
    if (validTicket(ticket, entry.name)) maximum = Math.max(maximum, ticket.number);
  }
  if (!Number.isSafeInteger(maximum + 1)) throw new Error("Partition lock ticket overflow");
  const ticket: PartitionLockTicket = {
    kind: "tradeblocks.market-data.partition-lock-ticket",
    version: 1,
    token,
    number: maximum + 1,
  };
  const handle = await fs.open(path.join(claimPath, "ticket.json"), "wx", 0o444);
  try {
    await handle.writeFile(canonicalJsonBytes(ticket));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(claimPath);
  return ticket.number;
}

async function releaseClaim(
  claimsDir: string,
  claimPath: string,
  token: string,
  directories: DurableDirectories,
): Promise<void> {
  const owner = await readCanonicalFile<PartitionLockOwner>(path.join(claimPath, "owner.json"));
  if (!validOwner(owner, token) || owner.pid !== process.pid) {
    throw new Error(`Refusing to release a partition claim owned by another writer: ${claimPath}`);
  }
  const releasedDir = path.join(path.dirname(claimsDir), "released");
  await directories.ensure(releasedDir);
  const releasedPath = path.join(releasedDir, token);
  await fs.rename(claimPath, releasedPath);
  await syncDirectory(claimsDir);
  await syncDirectory(releasedDir);
  await fs.rm(releasedPath, { recursive: true });
  await syncDirectory(releasedDir);
}

/**
 * Run `operation` while holding the one lock of a partition file.
 *
 * Every writer of a partition takes this lock around its whole read, merge and
 * replace, so two writers in any processes on this machine cannot lose each
 * other's rows. It does not reach across machines: a claim left by another host
 * is never taken over, and the wait then ends in an error.
 *
 * Calls nested inside `operation` for the same partition run directly, so a
 * caller can hold the lock across several store writes. Only sequential nested
 * writes are safe: they share the lock and are not serialized with each other.
 */
export async function withPartitionLock<T>(
  marketRoot: string,
  identity: PartitionLockIdentity,
  operation: () => Promise<T>,
  options: PartitionLockOptions = {},
): Promise<T> {
  const staleLockMs = options.staleLockMs ?? 30_000;
  const lockWaitMs = options.lockWaitMs ?? 5_000;
  const directories = options.directories ?? new DurableDirectories();
  const digest = partitionIdentityDigest(identity);
  // The first write into a new data folder comes before its market folder exists.
  await directories.ensure(path.resolve(marketRoot));
  const lockRoot = path.join(await partitionLocksRoot(marketRoot), digest.slice(0, 2), digest);
  const claimsDir = path.join(lockRoot, "claims");
  await directories.ensure(claimsDir);
  const outer = heldLocks.getStore() ?? [];
  if (outer.some((lock) => lock.key === lockRoot && lock.active)) return operation();
  const release = async (claimPath: string, token: string) => {
    await options.beforeRelease?.();
    await releaseClaim(claimsDir, claimPath, token, directories);
  };
  const token = randomUUID();
  const claimPath = await publishClaim(claimsDir, token);
  let ownTicket: number;
  try {
    ownTicket = await assignTicket(claimsDir, claimPath, token);
  } catch (error) {
    try {
      await release(claimPath, token);
    } catch (cleanupError) {
      throw attachPartitionLockCleanupError(error, cleanupError);
    }
    throw error;
  }
  const deadline = Date.now() + lockWaitMs;
  let acquired = false;
  let pollMs = 10;

  let operationFailed = false;
  let operationError: unknown;
  try {
    while (Date.now() <= deadline) {
      let blocked = false;
      const entries = await fs.readdir(claimsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === token) continue;
        if (!TOKEN_RE.test(entry.name)) {
          if (!entry.name.startsWith(".publishing-")) blocked = true;
          continue;
        }
        const otherPath = path.join(claimsDir, entry.name);
        const owner = await readCanonicalFile<PartitionLockOwner>(
          path.join(otherPath, "owner.json"),
        );
        if (!validOwner(owner, entry.name)) {
          blocked = true;
          continue;
        }
        const ticket = await readCanonicalFile<PartitionLockTicket>(
          path.join(otherPath, "ticket.json"),
        );
        if (!validTicket(ticket, entry.name)) {
          // A missing ticket is a valid interrupted-intent state and may be
          // recovered only with a valid, provably dead owner. Malformed
          // ticket bytes are ambiguous and permanently fail closed.
          try {
            await fs.stat(path.join(otherPath, "ticket.json"));
            blocked = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            if (!(await recoverClaim(claimsDir, entry.name, staleLockMs, directories)))
              blocked = true;
          }
          continue;
        }
        if (ticket.number < ownTicket || (ticket.number === ownTicket && entry.name < token)) {
          if (!(await recoverClaim(claimsDir, entry.name, staleLockMs, directories)))
            blocked = true;
        }
      }
      if (!blocked) {
        acquired = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      pollMs = Math.min(pollMs * 2, 200);
    }
    if (!acquired) {
      throw new Error(
        `Timed out acquiring partition lock: ${lockRoot} ` +
          `(another writer holds it; if none is running on any machine, remove its folder in claims/)`,
      );
    }
    const held: HeldLock = { key: lockRoot, active: true };
    try {
      return await heldLocks.run([...outer, held], operation);
    } finally {
      // Work that outlives the operation must not count as holding the lock.
      held.active = false;
    }
  } catch (error) {
    operationFailed = true;
    operationError = error;
    throw error;
  } finally {
    try {
      await release(claimPath, token);
    } catch (cleanupError) {
      if (operationFailed) {
        throw attachPartitionLockCleanupError(operationError, cleanupError);
      }
      throw cleanupError;
    }
  }
}
