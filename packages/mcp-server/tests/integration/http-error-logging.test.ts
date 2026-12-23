/**
 * Request contents must never reach the server log or an error response.
 *
 * Express logs any error no handler takes, and a body-parser error carries the
 * raw body, so a password or token in a malformed request would be written to
 * the log. The JSON parser's own message can quote the body as well.
 *
 * Express skips that logging when NODE_ENV is "test", so the server runs in a
 * child process with NODE_ENV=production and the test reads its real stderr.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const childSrc = resolve(here, "../fixtures/http-error-child.ts");
const childOut = resolve(here, "../fixtures/http-error-child.built.mjs");

const SENTINEL = "SENTINEL7f3a";
const JSON_TYPE = "application/json";
const FORM_TYPE = "application/x-www-form-urlencoded";

let child: ChildProcess;
let baseUrl: string;
let openUrl: string;
let stderr = "";

async function post(path: string, contentType: string, body: string) {
  const response = await fetch(new URL(path, baseUrl), {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  return { status: response.status, text: await response.text() };
}

/** Sends one request, then waits for the log line it must produce. */
async function postAndReadLog(path: string, contentType: string, body: string) {
  const before = stderr.length;
  const response = await post(path, contentType, body);
  const deadline = Date.now() + 10_000;
  while (!stderr.slice(before).includes("\n") && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 20));
  }
  // Anything Express logs itself is written just after the response.
  await new Promise((done) => setTimeout(done, 100));
  return { ...response, log: stderr.slice(before) };
}

beforeAll(async () => {
  await build({
    entryPoints: [childSrc],
    outfile: childOut,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node18",
    packages: "external",
    logLevel: "error",
  });
  child = spawn(process.execPath, [childOut], {
    env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk.toString()));
  const [[port, openPort]] = await Promise.race([
    once(child, "message"),
    once(child, "exit").then(() => {
      throw new Error(`server exited early:\n${stderr}`);
    }),
  ]);
  baseUrl = `http://127.0.0.1:${port}`;
  openUrl = `http://127.0.0.1:${openPort}`;
});

afterAll(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  await rm(childOut, { force: true });
});

describe.each(["/login", "/register", "/mcp"])("malformed JSON body on %s", (path) => {
  // The first body is quoted in the parser's message; the second is only on the error object.
  it.each([SENTINEL, `{"password":"${SENTINEL}",}`])("answers 400 without %s", async (body) => {
    const { status, text, log } = await postAndReadLog(path, JSON_TYPE, body);
    expect(status).toBe(400);
    expect(text).toBe('{"error":"Bad request"}');
    expect(log).toBe("HTTP request error: 400 entity.parse.failed\n");
  });
});

it("answers 413 for a JSON body that is too large", async () => {
  const body = JSON.stringify({ password: SENTINEL.repeat(20_000) });
  const { status, text, log } = await postAndReadLog("/login", JSON_TYPE, body);
  expect(status).toBe(413);
  expect(text).toBe('{"error":"Request body too large"}');
  expect(log).toBe("HTTP request error: 413 entity.too.large\n");
});

it("answers 413 for a form with too many fields", async () => {
  const body = `password=${SENTINEL}&`.repeat(1_500);
  const { status, log } = await postAndReadLog("/login", FORM_TYPE, body);
  expect(status).toBe(413);
  expect(log).toBe("HTTP request error: 413 parameters.too.many\n");
});

it("answers 400 for an unsupported charset, which the parser's message quotes", async () => {
  const { status, log } = await postAndReadLog("/login", `${JSON_TYPE}; charset=${SENTINEL}`, "{}");
  expect(status).toBe(400);
  expect(log).toBe("HTTP request error: 400 charset.unsupported\n");
});

it("answers 400 for a login body that is neither JSON nor a form", async () => {
  const { status, text } = await post("/login", "text/plain", SENTINEL);
  expect(status).toBe(400);
  expect(text).toBe('{"error":"Bad request"}');
});

it("answers 500 when a route throws, and logs where", async () => {
  const login = { username: "tester", password: "test-password", redirect_uri: SENTINEL };
  const { status, text, log } = await postAndReadLog("/login", JSON_TYPE, JSON.stringify(login));
  expect(status).toBe(500);
  expect(text).toBe('{"error":"Internal server error"}');
  expect(log).toMatch(/^HTTP request error: 500 TypeError\n(    at .+\n)+$/);
  expect(log).toContain("handleLogin");
});

it("logs where an MCP request failed, without the error message", async () => {
  const { status, text, log } = await postAndReadLog(`${openUrl}/mcp`, JSON_TYPE, "{}");
  expect(status).toBe(500);
  expect(JSON.parse(text).error).toEqual({ code: -32603, message: "Internal server error" });
  expect(log).toMatch(/^MCP request error: RangeError\n(    at .+\n)+$/);
  expect(log).toContain("failingFactory");
  expect(log).not.toContain(SENTINEL);
});

it("still serves well-formed requests, and no request left the sentinel in the log", async () => {
  expect((await fetch(`${baseUrl}/`)).status).toBe(200);
  expect((await post("/mcp", JSON_TYPE, "{}")).status).toBe(401);
  expect(stderr).not.toContain(SENTINEL);
});
