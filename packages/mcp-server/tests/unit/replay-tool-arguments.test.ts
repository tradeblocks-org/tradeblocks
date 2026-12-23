/** skip_quotes had no effect in any replay tool; the server now refuses it. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import { registerExitAnalysisTools } from "../../src/tools/exit-analysis.ts";
import {
  handleGetGreeksAttribution,
  registerGreeksAttributionTools,
} from "../../src/tools/greeks-attribution.ts";
import { refuseUnknownArguments } from "../../src/tools/middleware/strict-arguments.ts";
import { registerReplayTools } from "../../src/tools/replay.ts";

const schemas = new Map<string, z.ZodType>();
const descriptions = new Map<string, string>();
const server = refuseUnknownArguments({
  registerTool(name: string, config: { inputSchema: z.ZodType; description: string }) {
    schemas.set(name, config.inputSchema);
    descriptions.set(name, config.description);
  },
} as unknown as McpServer);
registerReplayTools(server, "/unused", {} as never);
registerExitAnalysisTools(server, "/unused", {} as never);
registerGreeksAttributionTools(server, "/unused", {} as never);

test.each(["replay_trade", "decompose_greeks", "get_greeks_attribution"])(
  "%s refuses skip_quotes by name",
  (name) => {
    const args = { block_id: "b", trade_index: 0 };
    expect(schemas.get(name)!.safeParse(args).success).toBe(true);
    const result = schemas.get(name)!.safeParse({ ...args, skip_quotes: false });
    expect(result.error?.issues[0].message).toContain("skip_quotes");
    expect(descriptions.get(name)).not.toContain("skip_quotes");
  },
);

test("get_greeks_attribution refuses a selector the mode does not use", async () => {
  const run = (args: Record<string, unknown>) =>
    handleGetGreeksAttribution(
      { block_id: "b", detailed: false, ...args } as never,
      "/unused",
      {} as never,
    );
  await expect(run({ mode: "summary", trade_index: 3 })).rejects.toThrow(
    "trade_index applies to instance mode only",
  );
  await expect(run({ mode: "instance", trade_index: 3, strategy: "A" })).rejects.toThrow(
    "strategy applies to summary mode only",
  );
});
