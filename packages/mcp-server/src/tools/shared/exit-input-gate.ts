/**
 * The one place that decides whether an input of analyze_exit_triggers or
 * batch_exit_analysis is valid.
 *
 * Two steps, both before any calculation: the shape of the call (the schemas
 * here), then the call against the replayed position (`checkAgainstPosition`).
 * An input that a trigger would not use is refused, so a result always answers
 * the question that was asked. Named exceptions, accepted without effect:
 * `threshold` on clockTimeExit and profitAction (it used to be required there),
 * and `unit: "dollar"`, the default, on any trigger.
 */

import { z } from "zod";
import type { TriggerType } from "../../utils/exit-triggers.ts";

// ---------------------------------------------------------------------------
// Shared value rules
// ---------------------------------------------------------------------------

export const calendarDate = z.iso.date("expected a calendar date YYYY-MM-DD");

const CLOCK = "([01]\\d|2[0-3]):[0-5]\\d";
const triggerClock = z.string().regex(new RegExp(`^${CLOCK}$`), "expected HH:MM, such as 09:45");
/** A trade clock; seconds are accepted, as trade logs write them, and not used. */
export const tradeClock = z
  .string()
  .regex(new RegExp(`^${CLOCK}(:[0-5]\\d)?$`), "expected HH:MM, such as 09:45");

export const exitTimestamp = z
  .string()
  .regex(new RegExp(`^\\d{4}-\\d{2}-\\d{2} ${CLOCK}$`), "expected YYYY-MM-DD HH:MM")
  .refine((v) => calendarDate.safeParse(v.slice(0, 10)).success, "that date does not exist");

const legNumber = z.number().int().min(0);

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

/** Every trigger field. Strict: a misspelled key is refused, not dropped. */
export const triggerFields = z.strictObject({
  type: z.enum([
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
  ]),
  threshold: z
    .number()
    .optional()
    .describe(
      "Trigger level. Required, except with exitAbove, exitBelow or trailAmount, which replace " +
        "it: leave it out there (0 is accepted, any other value is refused). For the delta " +
        "triggers it is compared with the absolute delta. profitTarget fires at the second point " +
        "in a row that reaches it. clockTimeExit and profitAction do not " +
        "use it.",
    ),
  unit: z
    .enum(["percent", "dollar"])
    .optional()
    .describe(
      "profitTarget, stopLoss, trailingStop and the steps of profitAction. 'percent': the level " +
        "is a fraction of the position's entry cost or credit (0.5 = 50%). Default 'dollar'.",
    ),
  expiry: calendarDate
    .optional()
    .describe("dteExit, required: the expiration date YYYY-MM-DD to count to."),
  openDate: calendarDate
    .optional()
    .describe(
      "ditExit, required in analyze_exit_triggers: the date YYYY-MM-DD to count from. " +
        "batch_exit_analysis uses each trade's own open date and refuses this.",
    ),
  clockTime: triggerClock
    .optional()
    .describe("clockTimeExit: HH:MM ET, two digits each. Default 15:00."),
  trailAmount: z
    .number()
    .positive()
    .optional()
    .describe("trailingStop: the trail in dollars. Replaces threshold; not with unit 'percent'."),
  steps: z
    .array(
      z.strictObject({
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
    .min(1)
    .optional()
    .describe("profitAction, required."),
  spreadWidth: z
    .number()
    .positive()
    .optional()
    .describe(
      "slRatioThreshold and slRatioMove, required: spread width in points. For slRatioMove it only " +
        "scales the reported ratio, not when it fires.",
    ),
  contracts: z
    .number()
    .min(1)
    .optional()
    .describe(
      "slRatioThreshold and slRatioMove: the position's number of contracts. Default 1, so give " +
        "it for any larger position. For slRatioMove it only scales the reported ratio.",
    ),
  legIndex: legNumber
    .optional()
    .describe(
      "perLegDelta: check this leg alone (0-based index into the position's legs, also inside a " +
        "leg group, where it must be one of the group's leg_indices). Without it, threshold is " +
        "checked against every leg.",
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

type TriggerInput = z.infer<typeof triggerFields>;
type TriggerField = Exclude<keyof TriggerInput, "type">;

interface FieldUse {
  required: TriggerField[];
  optional: TriggerField[];
  /** Whether a threshold can mean something. A level at which it always fires does not. */
  thresholdOk?: (threshold: number) => boolean;
}
const positive = (n: number): boolean => n > 0;
const notNegative = (n: number): boolean => n >= 0;
const LEVEL: FieldUse = { required: ["threshold"], optional: [], thresholdOk: positive };

/** Which fields each trigger type uses. A field a type does not list is refused on it. */
export const FIELD_USE: Record<TriggerType, FieldUse> = {
  profitTarget: { required: ["threshold"], optional: ["unit"] },
  stopLoss: { required: ["threshold"], optional: ["unit"] },
  trailingStop: {
    required: ["threshold"],
    optional: ["trailAmount", "unit"],
    thresholdOk: positive,
  },
  profitAction: { required: ["steps"], optional: ["unit", "threshold"] },
  dteExit: { required: ["threshold", "expiry"], optional: [], thresholdOk: notNegative },
  ditExit: { required: ["threshold", "openDate"], optional: [], thresholdOk: notNegative },
  clockTimeExit: { required: [], optional: ["clockTime", "threshold"] },
  underlyingPriceMove: LEVEL,
  vixMove: LEVEL,
  vix9dMove: LEVEL,
  vix9dVixRatio: LEVEL,
  positionDelta: {
    required: ["threshold"],
    optional: ["exitAbove", "exitBelow"],
    thresholdOk: positive,
  },
  perLegDelta: {
    required: ["threshold"],
    optional: ["legIndex", "exitAbove", "exitBelow"],
    thresholdOk: positive,
  },
  slRatioThreshold: {
    required: ["threshold", "spreadWidth"],
    optional: ["contracts"],
    thresholdOk: positive,
  },
  slRatioMove: { required: ["threshold", "spreadWidth"], optional: ["contracts"] },
};

const USE_ANALYZE = "Use analyze_exit_triggers on one trade at a time.";
const NO_PRICES = `is not supported by batch_exit_analysis, which loads no underlying or VIX prices. ${USE_ANALYZE}`;

/** Trigger types that batch_exit_analysis cannot evaluate over many trades, and why. */
export const NOT_IN_BATCH: Partial<Record<TriggerType, string>> = {
  underlyingPriceMove: NO_PRICES,
  vixMove: NO_PRICES,
  vix9dMove: NO_PRICES,
  vix9dVixRatio: NO_PRICES,
  dteExit: `is not supported by batch_exit_analysis: one expiry cannot fit every trade. ${USE_ANALYZE}`,
};

/** Why the trigger is refused, or null when every field in it has one clear use. */
function refusal(t: TriggerInput, batch: boolean): string | null {
  if (batch && NOT_IN_BATCH[t.type]) return `${t.type} ${NOT_IN_BATCH[t.type]}`;
  if (batch && t.type === "ditExit" && t.openDate !== undefined) {
    return "Leave openDate out: batch_exit_analysis counts from each trade's own open date.";
  }

  const use = FIELD_USE[t.type];
  const used: string[] = [...use.required, ...use.optional];
  for (const [field, value] of Object.entries(t)) {
    if (field === "type" || value === undefined || used.includes(field)) continue;
    if (field === "unit" && value === "dollar") continue;
    return `${t.type} does not use ${field}.`;
  }

  // These replace threshold, so only one of them can be meant.
  const levels = (["exitAbove", "exitBelow", "trailAmount"] as const).filter(
    (field) => t[field] !== undefined,
  );
  if (levels.length > 1) return "Give either exitAbove or exitBelow; for a band, use two triggers.";
  const [level] = levels;
  if (level) {
    if (t.type === "perLegDelta" && t.legIndex === undefined) {
      return `perLegDelta with ${level} needs legIndex to say which leg.`;
    }
    if (level === "trailAmount" && t.unit === "percent") {
      return "trailAmount is in dollars; with unit 'percent', give the trail as threshold.";
    }
    if (t.threshold !== undefined && t.threshold !== 0) {
      return `${level} replaces threshold; leave threshold out, or use two triggers to check both.`;
    }
  }
  for (const field of use.required) {
    if (t[field] !== undefined || (field === "threshold" && level)) continue;
    if (batch && field === "openDate") continue;
    return `${t.type} needs ${field === "threshold" ? "a threshold" : field}.`;
  }
  if (!level && t.threshold !== undefined && use.thresholdOk && !use.thresholdOk(t.threshold)) {
    return `${t.type} cannot use threshold ${t.threshold}: it would fire at once or never.`;
  }
  return null;
}

const triggerSchema = (batch: boolean) =>
  triggerFields
    .superRefine((t, ctx) => {
      const message = refusal(t, batch);
      if (message) ctx.addIssue({ code: "custom", message });
    })
    // The engine does not read threshold where the gate lets it be left out.
    .transform((t) => ({ ...t, threshold: t.threshold ?? 0 }));

export const exitTriggerSchema = triggerSchema(false);
export const batchExitTriggerSchema = triggerSchema(true);

export const legGroupSchema = z.strictObject({
  label: z.string().min(1),
  leg_indices: z
    .array(legNumber)
    .min(1)
    .describe("0-based indices of the position's legs in this group, each once"),
  triggers: z.array(exitTriggerSchema),
});

/** batch_exit_analysis evaluates whole positions; a call that sets this is refused. */
export const noLegGroups = z
  .unknown()
  .refine((value) => value === undefined, {
    message: `leg_groups is not supported by batch_exit_analysis, which evaluates candidate_policy on the whole position only. ${USE_ANALYZE}`,
  })
  .optional()
  .describe(
    "Not supported here: a call that sets it is refused. Use analyze_exit_triggers on one trade " +
      "at a time for leg-group triggers.",
  );

// ---------------------------------------------------------------------------
// The call against the position
// ---------------------------------------------------------------------------

/** Dates belong to explicit legs; a trade from a block is replayed on its own dates. */
export function refuseDatesOfBlockTrade(call: {
  legs?: unknown[];
  open_date?: string;
  close_date?: string;
}): void {
  if (!call.legs?.length && (call.open_date !== undefined || call.close_date !== undefined)) {
    throw new Error(
      "open_date and close_date apply to explicit legs only; a trade from a block uses its own dates",
    );
  }
}

export interface PositionToCheck {
  legs: ReadonlyArray<{ quantity: number }>;
  /** Timestamps "YYYY-MM-DD HH:MM" of the first and last point of the P&L path. */
  firstPoint: string;
  lastPoint: string;
  entryCost: number;
}

/**
 * Refuse a call that asks something this position cannot answer. Throws with the
 * reason; analyze_exit_triggers returns it, batch_exit_analysis lists the trade
 * in skippedTrades.
 */
export function checkAgainstPosition(
  position: PositionToCheck,
  call: {
    triggers: ReadonlyArray<TriggerInput>;
    legGroups?: ReadonlyArray<z.infer<typeof legGroupSchema>>;
    actualExit?: string;
  },
): void {
  const { legs, firstPoint, lastPoint, entryCost } = position;
  const hasLegs = `the position has ${legs.length} leg(s), numbered from 0`;

  const checkTriggers = (
    triggers: ReadonlyArray<TriggerInput>,
    indices: number[],
    where: string,
  ): void => {
    for (const t of triggers) {
      if (t.legIndex !== undefined && t.legIndex >= legs.length) {
        throw new Error(`${where}legIndex ${t.legIndex} does not exist: ${hasLegs}.`);
      }
      if (t.legIndex !== undefined && !indices.includes(t.legIndex)) {
        throw new Error(
          `${where}legIndex ${t.legIndex} is not one of its leg_indices [${indices.join(", ")}]. ` +
            "legIndex counts the position's legs, not the group's.",
        );
      }
      if (t.type.startsWith("slRatio") && !indices.some((i) => legs[i].quantity < 0)) {
        throw new Error(`${where}${t.type} needs a short leg, and there is none.`);
      }
      if (t.unit === "percent" && entryCost === 0) {
        throw new Error(`${where}${t.type} cannot use unit 'percent': the entry cost is 0.`);
      }
      if (t.expiry !== undefined && t.expiry < firstPoint.slice(0, 10)) {
        throw new Error(
          `${where}dteExit expiry ${t.expiry} is before the first point ${firstPoint}.`,
        );
      }
      if (t.openDate !== undefined && t.openDate > firstPoint.slice(0, 10)) {
        throw new Error(
          `${where}ditExit openDate ${t.openDate} is after the first point ${firstPoint}.`,
        );
      }
    }
  };

  checkTriggers(
    call.triggers,
    legs.map((_, i) => i),
    "",
  );
  const labels = (call.legGroups ?? []).map((group) => group.label);
  const repeated = labels.find((label, i) => labels.indexOf(label) !== i);
  if (repeated !== undefined) throw new Error(`Two leg groups are labelled "${repeated}".`);
  for (const group of call.legGroups ?? []) {
    const where = `leg group "${group.label}": `;
    const unknown = group.leg_indices.find((i) => i >= legs.length);
    if (unknown !== undefined) {
      throw new Error(`${where}leg_indices names leg ${unknown}, but ${hasLegs}.`);
    }
    if (new Set(group.leg_indices).size !== group.leg_indices.length) {
      throw new Error(`${where}leg_indices names a leg twice: [${group.leg_indices.join(", ")}].`);
    }
    checkTriggers(group.triggers, group.leg_indices, where);
  }

  const { actualExit } = call;
  if (
    actualExit !== undefined &&
    (actualExit < firstPoint || actualExit.slice(0, 10) > lastPoint.slice(0, 10))
  ) {
    throw new Error(
      `actual_exit_timestamp ${actualExit} is outside the replayed path ${firstPoint} to ${lastPoint}.`,
    );
  }
}
