/** @jest-environment node */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO_ROOT = join(__dirname, "../..");
const WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/release.yml");
const PACKAGE_VERSION: string = JSON.parse(
  readFileSync(join(REPO_ROOT, "packages/mcp-server/package.json"), "utf8"),
).version;

function extractCheckStepScript(): string {
  const lines = readFileSync(WORKFLOW_PATH, "utf8").split("\n");
  const start = lines.findIndex((line) => line.includes("name: Check if version exists on npm"));
  if (start === -1) {
    throw new Error("Could not find 'Check if version exists on npm' step in release.yml");
  }
  const runLine = lines.findIndex((line, idx) => idx > start && /^\s+run:\s*\|\s*$/.test(line));
  if (runLine === -1) {
    throw new Error("Could not find block 'run: |' in 'Check if version exists on npm' step");
  }
  const firstBody = lines[runLine + 1];
  const indent = firstBody.match(/^(\s+)/)?.[1].length ?? 0;
  if (indent === 0) {
    throw new Error("Unexpected indentation in release.yml check step");
  }
  const body: string[] = [];
  for (let i = runLine + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    const leading = line.match(/^(\s*)/)?.[1].length ?? 0;
    if (leading < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

function runCheckStep(options: {
  headSha: string;
  npmStdout: string;
  npmStderr?: string;
  npmExitCode?: number;
}) {
  const scratch = mkdtempSync(join(tmpdir(), "release-npm-view-test-"));
  try {
    const binDir = join(scratch, "bin");
    const npmBin = join(binDir, "npm");
    const stdoutFile = join(scratch, "npm-stdout.txt");
    const stderrFile = join(scratch, "npm-stderr.txt");
    const outputFile = join(scratch, "github-output.txt");

    writeFileSync(stdoutFile, options.npmStdout, "utf8");
    writeFileSync(stderrFile, options.npmStderr ?? "", "utf8");
    writeFileSync(outputFile, "", "utf8");

    const scriptDir = dirname(npmBin);
    mkdirSync(scriptDir, { recursive: true });
    writeFileSync(
      npmBin,
      [
        "#!/usr/bin/env bash",
        `cat ${JSON.stringify(stdoutFile)}`,
        `cat ${JSON.stringify(stderrFile)} >&2`,
        `exit ${options.npmExitCode ?? 0}`,
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(npmBin, 0o755);

    const stepScript = extractCheckStepScript();
    const res = spawnSync("bash", ["-e", "-c", stepScript], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HEAD_SHA: options.headSha,
        GITHUB_OUTPUT: outputFile,
      },
    });

    const outputs: Record<string, string> = {};
    for (const line of readFileSync(outputFile, "utf8").split("\n")) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        outputs[line.slice(0, idx)] = line.slice(idx + 1);
      }
    }
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      outputs,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe("release.yml npm-already-published check", () => {
  const matchingSha = "d09b6efa9b7e518296ec53a0c0d2d3ce94f95298";
  const otherSha = "49b2196384cd673938184d98cfc263f64160c91f";

  it("parses npm 12 array output at matching gitHead as ready and latest", () => {
    const result = runCheckStep({
      headSha: matchingSha,
      npmStdout: JSON.stringify([
        {
          version: PACKAGE_VERSION,
          gitHead: matchingSha,
          "dist-tags": { latest: PACKAGE_VERSION },
        },
      ]),
    });

    expect(result.status).toBe(0);
    expect(result.outputs).toEqual({
      exists: "true",
      ready: "true",
      is_latest: "true",
    });
  });

  it("sets is_latest=false when npm 12 array output reports a newer latest dist-tag", () => {
    const result = runCheckStep({
      headSha: matchingSha,
      npmStdout: JSON.stringify([
        {
          version: PACKAGE_VERSION,
          gitHead: matchingSha,
          "dist-tags": { latest: "9.9.9" },
        },
      ]),
    });

    expect(result.status).toBe(0);
    expect(result.outputs).toEqual({
      exists: "true",
      ready: "true",
      is_latest: "false",
    });
  });

  it("sets ready=false when npm 12 array output has a different gitHead", () => {
    const result = runCheckStep({
      headSha: otherSha,
      npmStdout: JSON.stringify([
        {
          version: PACKAGE_VERSION,
          gitHead: matchingSha,
          "dist-tags": { latest: PACKAGE_VERSION },
        },
      ]),
    });

    expect(result.status).toBe(0);
    expect(result.outputs).toEqual({
      exists: "true",
      ready: "false",
      is_latest: "false",
    });
  });

  it("continues parsing npm 11 object output at matching gitHead", () => {
    const result = runCheckStep({
      headSha: matchingSha,
      npmStdout: JSON.stringify({
        version: PACKAGE_VERSION,
        gitHead: matchingSha,
        "dist-tags": { latest: PACKAGE_VERSION },
      }),
    });

    expect(result.status).toBe(0);
    expect(result.outputs).toEqual({
      exists: "true",
      ready: "true",
      is_latest: "true",
    });
  });

  it("marks version unpublished on E404 and fails loudly on non-404 npm errors", () => {
    const notFound = runCheckStep({
      headSha: matchingSha,
      npmStdout: JSON.stringify({ error: { code: "E404" } }),
      npmStderr: "npm error code E404\n",
      npmExitCode: 1,
    });
    expect(notFound.status).toBe(0);
    expect(notFound.outputs).toEqual({ exists: "false" });

    const outage = runCheckStep({
      headSha: matchingSha,
      npmStdout: "",
      npmStderr: "npm error code E503\n",
      npmExitCode: 1,
    });
    expect(outage.status).toBe(1);
    expect(outage.stderr).toContain("E503");
  });
});
