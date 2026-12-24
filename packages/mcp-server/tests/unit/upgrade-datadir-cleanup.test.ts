import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, it, expect, afterEach } from "@jest/globals";
import { closeConnection, upgradeToReadWrite } from "../../src/test-exports.ts";

describe("upgradeToReadWrite across distinct temp data directories", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await closeConnection();
    for (const dir of dirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not recreate an earlier deleted tb-* directory with a stale market.duckdb path", async () => {
    const root1 = await fs.mkdtemp(path.join(os.tmpdir(), "tb-upgrade-cleanup-1-"));
    dirs.push(root1);

    await upgradeToReadWrite(root1);
    await closeConnection();
    await fs.rm(root1, { recursive: true, force: true });

    const root2 = await fs.mkdtemp(path.join(os.tmpdir(), "tb-upgrade-cleanup-2-"));
    dirs.push(root2);

    await upgradeToReadWrite(root2);
    await closeConnection();
    await fs.rm(root2, { recursive: true, force: true });

    const root1Exists = await fs
      .access(root1)
      .then(() => true)
      .catch(() => false);
    const root2Exists = await fs
      .access(root2)
      .then(() => true)
      .catch(() => false);

    expect(root1Exists).toBe(false);
    expect(root2Exists).toBe(false);
  });
});
