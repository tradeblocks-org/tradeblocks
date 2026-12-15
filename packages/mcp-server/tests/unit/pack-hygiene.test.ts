/**
 * pack-hygiene.test.ts
 *
 * Verifies that `npm pack` of `packages/mcp-server` excludes transient
 * JavaScript/sourcemap byproducts generated under `src/` by the test suite
 * (notably `src/utils/iv-solver-worker.js` from `tests/global-setup.mjs`)
 * while preserving every intentional `./src/...` package export target.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "../..");

interface PackEntry {
  path: string;
}

interface PackResult {
  files: PackEntry[];
}

function collectExportTargets(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  if (entry && typeof entry === "object") {
    return Object.values(entry as Record<string, unknown>).flatMap((value) =>
      collectExportTargets(value),
    );
  }
  return [];
}

describe("mcp-server npm pack hygiene", () => {
  it("excludes transient src JS byproducts while keeping intentional src exports", () => {
    // Jest globalSetup produces src/utils/iv-solver-worker.js before tests run.
    // Assert it actually exists on disk so this test exercises the real leak path.
    const transientWorker = resolve(packageRoot, "src/utils/iv-solver-worker.js");
    expect(existsSync(transientWorker)).toBe(true);

    const raw = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: packageRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(raw) as PackResult | PackResult[];
    const result = Array.isArray(parsed) ? parsed[0] : parsed;
    const packedPaths = new Set(result.files.map((file) => file.path));

    const leakedSrcArtifacts = [...packedPaths].filter((filePath) =>
      /^src\/.*\.(?:js|mjs|cjs|js\.map)$/.test(filePath),
    );
    expect(leakedSrcArtifacts).toEqual([]);

    const pkg = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as {
      exports?: Record<string, unknown>;
    };
    const srcExportTargets = Object.values(pkg.exports ?? {})
      .flatMap((entry) => collectExportTargets(entry))
      .filter((target) => target.startsWith("./src/"))
      .map((target) => target.slice(2));

    expect(srcExportTargets.length).toBeGreaterThan(0);
    for (const target of srcExportTargets) {
      expect(packedPaths.has(target)).toBe(true);
    }
    expect(packedPaths.has("src/utils/iv-solver-worker.ts")).toBe(true);
  });
});
