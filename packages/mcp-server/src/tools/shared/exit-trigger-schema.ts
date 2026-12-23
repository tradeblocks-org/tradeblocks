/**
 * Exit trigger input shared by analyze_exit_triggers and batch_exit_analysis.
 *
 * An input that a trigger would not use is refused, so a caller never gets a
 * result for a different trigger than the one described.
 */

import { z } from "zod";

const triggerTypeEnum = z.enum([
  "profitTarget",
  "stopLoss",
  "trailingStop",
  "profitAction",
  "dteExit",
  "ditExit",
  "clockTimeExit",
  "underlyingPriceMove",
  "positionDelta",
  "perLegDelta",
  "vixMove",
  "vix9dMove",
  "vix9dVixRatio",
  "slRatioThreshold",
  "slRatioMove",
]);

const triggerFields = z.object({
  type: triggerTypeEnum,
  threshold: z
    .number()
    .optional()
    .describe(
      "Trigger level. Required, except with exitAbove or exitBelow, which replace it: leave it " +
        "out there (0 is accepted, any other value is refused). For the delta triggers it is " +
        "compared with the absolute delta.",
    ),
  unit: z.enum(["percent", "dollar"]).default("dollar").optional(),
  expiry: z.string().optional(),
  openDate: z.string().optional(),
  clockTime: z.string().optional(),
  trailAmount: z.number().optional(),
  steps: z
    .array(
      z.object({
        armAt: z.number(),
        stopAt: z.number(),
        closeAllocationPct: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Fraction of REMAINING position to close at this milestone (0-1)"),
      }),
    )
    .optional(),
  spreadWidth: z.number().optional(),
  contracts: z.number().optional(),
  legIndex: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "perLegDelta only: check this leg alone (0-based index into the position's legs, also " +
        "inside a leg group, where it must be one of the group's leg_indices). Without it, " +
        "threshold is checked against every leg.",
    ),
  exitAbove: z
    .number()
    .optional()
    .describe(
      "positionDelta, or perLegDelta with legIndex: fire when the signed position delta is above " +
        "this. Replaces threshold. Not together with exitBelow; use two triggers for a band.",
    ),
  exitBelow: z
    .number()
    .optional()
    .describe(
      "positionDelta, or perLegDelta with legIndex: fire when the signed position delta is below " +
        "this. Replaces threshold. Not together with exitAbove; use two triggers for a band.",
    ),
});

/** Why this combination of inputs has no clear meaning, or null when it has one. */
function unclearTrigger(t: z.infer<typeof triggerFields>): string | null {
  const bound =
    t.exitAbove !== undefined ? "exitAbove" : t.exitBelow !== undefined ? "exitBelow" : null;
  if (t.legIndex !== undefined && t.type !== "perLegDelta") {
    return `legIndex applies to perLegDelta only, not to ${t.type}.`;
  }
  if (bound === null) {
    return t.threshold === undefined ? `${t.type} needs a threshold.` : null;
  }
  if (t.type !== "positionDelta" && t.type !== "perLegDelta") {
    return `${bound} applies to positionDelta and perLegDelta only, not to ${t.type}.`;
  }
  if (t.exitAbove !== undefined && t.exitBelow !== undefined) {
    return "Give either exitAbove or exitBelow; for a band, use two triggers.";
  }
  if (t.type === "perLegDelta" && t.legIndex === undefined) {
    return `perLegDelta with ${bound} needs legIndex to say which leg.`;
  }
  if (t.threshold !== undefined && t.threshold !== 0) {
    return `${bound} replaces threshold; leave threshold out, or use two triggers to check both.`;
  }
  return null;
}

export const exitTriggerSchema = triggerFields
  .superRefine((t, ctx) => {
    const message = unclearTrigger(t);
    if (message) ctx.addIssue({ code: "custom", message });
  })
  // The engine ignores threshold when a bound is set, and nothing else may omit it.
  .transform((t) => ({ ...t, threshold: t.threshold ?? 0 }));
