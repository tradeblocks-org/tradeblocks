/**
 * Exit Trigger Evaluation Engine
 *
 * Pure logic module (no I/O, no DuckDB, no fetch) that evaluates 15 exit
 * trigger types against a greeks-enriched P&L path from trade replay.
 *
 * Provides the computational heart of the `analyze_exit_triggers` tool.
 */

import type { PnlPoint, ReplayLeg } from "./trade-replay.ts";
import {
  addMoney,
  formatMoney,
  fromMoney,
  legPnlMoney,
  moneyAtLeast,
  thresholdFromEntryCost,
  toMoneyField,
  type Money,
} from "./money.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TriggerType =
  | "profitTarget"
  | "stopLoss"
  | "trailingStop"
  | "profitAction"
  | "dteExit"
  | "ditExit"
  | "clockTimeExit"
  | "underlyingPriceMove"
  | "positionDelta"
  | "perLegDelta"
  | "vixMove"
  | "vix9dMove"
  | "vix9dVixRatio"
  | "slRatioThreshold"
  | "slRatioMove";

export interface PartialClose {
  index: number;
  pnlAtFire: number;
  allocation: number;
  trigger: string;
}

export interface ExitTriggerConfig {
  type: TriggerType;
  threshold: number;
  unit?: "percent" | "dollar"; // D-07: default 'dollar', backwards compatible
  steps?: Array<{ armAt: number; stopAt: number; closeAllocationPct?: number }>;
  // Context-specific optional fields:
  expiry?: string; // YYYY-MM-DD for dteExit
  openDate?: string; // YYYY-MM-DD for ditExit
  clockTime?: string; // "HH:MM" for clockTimeExit (threshold ignored)
  trailAmount?: number; // Dollar trail for trailingStop (not used with unit "percent")
  // Directional delta fields (per-leg directional exits):
  legIndex?: number; // perLegDelta: 0-based index into the position's legs, inside leg groups too
  exitAbove?: number; // Fire when value > exitAbove (directional, no abs)
  exitBelow?: number; // Fire when value < exitBelow (directional, no abs)
  // Data maps for triggers needing external prices:
  underlyingPrices?: Map<string, number>; // timestamp -> price
  vixPrices?: Map<string, number>; // timestamp -> VIX price
  vix9dPrices?: Map<string, number>; // timestamp -> VIX9D price
  // S/L ratio inputs:
  spreadWidth?: number; // Width of spread in dollars
  contracts?: number; // Number of contracts
  multiplier?: number; // Default 100
  // profitTarget confirmation: N synchronized-quote bars at-or-above threshold required before firing (default 2 = require two synchronized-quote confirmations before firing; set to 1 to fire on the first cross)
  requiredHits?: number;
  // Internal: set by handler when unit='percent' to compute dollar threshold
  entryCost?: number; // D-11: cost/credit of entry (negative = credit received)
  entrySLRatio?: number; // Runtime-hydrated opening short/long ratio for slRatioMove
}

export interface TriggerFireEvent {
  type: TriggerType;
  firedAt: string; // Timestamp when trigger fired
  pnlAtFire: number; // Strategy P&L when trigger fired
  index: number; // Index into pnlPath
  detail?: string; // Human-readable description
}

export interface ExitTriggerResult {
  triggers: TriggerFireEvent[]; // All triggers that fired (sorted by fire time)
  firstToFire: TriggerFireEvent | null; // Earliest trigger
  actualExit?: {
    timestamp: string;
    pnl: number;
    pnlDifference: number; // firstToFire.pnl - actualExit.pnl
  };
  partialCloses?: PartialClose[]; // Partial position closes from profitAction steps
  // How far each trigger was checked, in input order. The only basis for "did not fire".
  checks: TriggerCheck[];
  // Points a delta trigger could not evaluate because a leg had no delta (from checks).
  skippedPoints?: Array<{ type: TriggerType; points: number }>;
  summary: string;
}

export interface TriggerCheck {
  triggerIndex: number; // Index into the triggers of this position or leg group
  type: TriggerType;
  // "notFired" only when every expected point was evaluated.
  status: "fired" | "notFired" | "partlyChecked" | "notChecked";
  evaluated: number; // Points at which the trigger's condition was really compared
  expected: number; // Points up to where it fired, else the whole path (dteExit: to expiry)
  note?: string; // What was not checked and why
}

/** What evaluateTrigger counts while it runs. */
export interface EvaluationCount {
  evaluated: number;
  /** Set when a move could not be measured from the first point of the path. */
  measuredFrom?: string;
}

export interface LegGroupConfig {
  label: string;
  legIndices: number[];
  triggers: ExitTriggerConfig[];
}

export interface LegGroupResult {
  label: string;
  result: ExitTriggerResult;
  groupPnl: number[];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Parse "YYYY-MM-DD" to UTC midnight, so that every calendar day is 24 hours long. */
function parseDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** Extract date portion "YYYY-MM-DD" from timestamp "YYYY-MM-DD HH:MM". */
function extractDate(timestamp: string): string {
  return timestamp.slice(0, 10);
}

/** Extract time portion "HH:MM" from timestamp "YYYY-MM-DD HH:MM". */
function extractTime(timestamp: string): string {
  return timestamp.slice(11, 16);
}

/** Calendar days between two dates (absolute). */
function calendarDaysBetween(a: Date, b: Date): number {
  const MS_PER_DAY = 86_400_000;
  return Math.abs(Math.floor((b.getTime() - a.getTime()) / MS_PER_DAY));
}

/** Compute S/L ratio for spread positions. */
function computeSLRatio(
  point: PnlPoint,
  legs: ReplayLeg[],
  spreadWidth: number,
  contracts: number,
  multiplier: number,
): number {
  // Spread value = sum of abs(markPrice * quantity * multiplier) for short legs
  let spreadValue = 0;
  for (let i = 0; i < legs.length; i++) {
    if (legs[i].quantity < 0) {
      const markPrice = point.legPrices[i] ?? 0;
      spreadValue += Math.abs(markPrice * legs[i].quantity * legs[i].multiplier);
    }
  }
  const maxLoss = spreadWidth * contracts * multiplier;
  if (maxLoss === 0) return 0;
  return spreadValue / maxLoss;
}

function computeSLRatioMove(initial: number, current: number): number {
  if (initial === 0) return current === 0 ? 0 : Number.POSITIVE_INFINITY;
  return (current - initial) / initial;
}

function crossesDirectionalMove(pctMove: number, threshold: number): boolean {
  if (threshold < 0) return pctMove <= threshold;
  if (threshold > 0) return pctMove >= threshold;
  return pctMove !== 0;
}

/** Expiry date "YYYY-MM-DD" from an OCC ticker, or null when it is not one. */
function occExpiry(occTicker: string): string | null {
  const m = occTicker.match(/(\d{2})(\d{2})(\d{2})[CP]\d{8}$/);
  return m ? `20${m[1]}-${m[2]}-${m[3]}` : null;
}

/** True when the leg no longer exists at this point: its expiry date has passed. */
function isExpired(point: PnlPoint, leg?: ReplayLeg): boolean {
  const expiry = leg ? occExpiry(leg.occTicker) : null;
  return expiry !== null && extractDate(point.timestamp) > expiry;
}

/**
 * A leg's delta for the delta triggers: 0 after its expiry date (the front leg
 * of a calendar held past the front expiry), null when it is unknown.
 */
function legDeltaAt(point: PnlPoint, legIndex: number, leg?: ReplayLeg): number | null {
  return point.legGreeks?.[legIndex]?.delta ?? (isExpired(point, leg) ? 0 : null);
}

/**
 * Net delta of the whole position for positionDelta, or null when it is unknown.
 * A leg without a delta makes it unknown: counting it as 0 would drop the leg (a
 * missing in-the-money short leg hides the breach) or, with all legs missing,
 * read 0 and fire an exitBelow. A leg past its expiry date is not missing: it is
 * gone and counts as 0.
 */
function knownNetDelta(point: PnlPoint, legs: ReplayLeg[]): number | null {
  if (point.legGreeks?.some((_, li) => legDeltaAt(point, li, legs[li]) == null)) return null;
  if (point.netDelta != null) return point.netDelta;
  const allExpired =
    point.legGreeks != null && legs.length > 0 && legs.every((leg) => isExpired(point, leg));
  return allExpired ? 0 : null;
}

function adjustLegDeltaForPosition(rawDelta: number, leg?: ReplayLeg): number {
  return leg != null && leg.quantity < 0 ? -rawDelta : rawDelta;
}

/** Render a configured ratio as a percentage without rounding it. */
function formatPercent(ratio: number): string {
  const negative = ratio < 0;
  const [coefficient, exponentText] = Math.abs(ratio).toString().split("e");
  const exponent = Number(exponentText ?? 0);
  const decimalAt = coefficient.indexOf(".");
  const digits = coefficient.replace(".", "");
  const shiftedDecimalAt = (decimalAt === -1 ? digits.length : decimalAt) + exponent + 2;

  let percentage: string;
  if (shiftedDecimalAt <= 0) {
    percentage = `0.${"0".repeat(-shiftedDecimalAt)}${digits}`;
  } else if (shiftedDecimalAt >= digits.length) {
    percentage = `${digits}${"0".repeat(shiftedDecimalAt - digits.length)}`;
  } else {
    percentage = `${digits.slice(0, shiftedDecimalAt)}.${digits.slice(shiftedDecimalAt)}`;
  }

  percentage = percentage.replace(/^0+(?=\d)/, "");
  if (percentage.includes(".")) percentage = percentage.replace(/0+$/, "").replace(/\.$/, "");
  return `${negative ? "-" : ""}${percentage}%`;
}

// ---------------------------------------------------------------------------
// evaluateProfitAction — partial close aware evaluator
// ---------------------------------------------------------------------------

/**
 * Evaluate a profitAction trigger with partial close support.
 * Steps with closeAllocationPct will close a fraction of the REMAINING position
 * when their armAt is first reached. The remaining position's P&L is scaled down.
 *
 * Returns both the fire event (stop hit on remaining) and any partial closes.
 */
export function evaluateProfitAction(
  trigger: ExitTriggerConfig,
  pnlPath: PnlPoint[],
  _legs: ReplayLeg[],
): { fireEvent: TriggerFireEvent | null; partialCloses: PartialClose[]; evaluated: number } {
  const partialCloses: PartialClose[] = [];

  if (pnlPath.length === 0 || !trigger.steps?.length) {
    return { fireEvent: null, partialCloses, evaluated: 0 };
  }
  if (trigger.unit === "percent" && trigger.entryCost == null) {
    return { fireEvent: null, partialCloses, evaluated: 0 };
  }

  const scale = trigger.unit === "percent" ? Math.abs(trigger.entryCost!) : 1;
  // Each step's arm and stop enter the money domain where they are DERIVED, so
  // the threshold reported back is the threshold compared against.
  const entryCostMoney = trigger.unit === "percent" ? toMoneyField(scale, "entry cost") : 0;
  const stepDollars = (value: number, field: string): number =>
    trigger.unit === "percent"
      ? fromMoney(thresholdFromEntryCost(entryCostMoney, value, field))
      : fromMoney(toMoneyField(value, field));

  const normalizedSteps = [...trigger.steps]
    .sort((a, b) => a.armAt - b.armAt)
    .map((step) => ({
      armAt: stepDollars(step.armAt, "steps.armAt"),
      stopAt: stepDollars(step.stopAt, "steps.stopAt"),
      closeAllocationPct: step.closeAllocationPct,
    }));

  let remainingAllocation = 1.0;
  let runningMaxPnl = -Infinity;
  // Track which steps have already triggered their partial close
  const stepPartialFired = new Array(normalizedSteps.length).fill(false);

  for (let i = 0; i < pnlPath.length; i++) {
    const point = pnlPath[i];
    const pnl = point.strategyPnl;

    if (pnl > runningMaxPnl) runningMaxPnl = pnl;

    // Check each step for partial close (only when armAt first reached)
    for (let s = 0; s < normalizedSteps.length; s++) {
      const step = normalizedSteps[s];
      if (
        !stepPartialFired[s] &&
        step.closeAllocationPct &&
        Number.isFinite(runningMaxPnl) &&
        runningMaxPnl >= step.armAt
      ) {
        stepPartialFired[s] = true;
        const closeAmt = remainingAllocation * step.closeAllocationPct;
        partialCloses.push({
          index: i,
          pnlAtFire: pnl * remainingAllocation * step.closeAllocationPct,
          allocation: closeAmt,
          trigger: "profitAction",
        });
        remainingAllocation -= closeAmt;
      }
    }

    // Compute active stop floor (same logic as original)
    // The running maximum starts as an UNARMED SENTINEL, not an amount, and only
    // a real point sets one. It is therefore never converted into the money
    // domain, which correctly refuses a non-finite input.
    let activeFloor = -Infinity;
    if (Number.isFinite(runningMaxPnl)) {
      for (const step of normalizedSteps) {
        if (runningMaxPnl >= step.armAt) {
          activeFloor = Math.max(activeFloor, step.stopAt);
        }
      }
    }

    // Check if stop hit on remaining allocation
    // Scaled comparison: pnl * remainingAllocation <= activeFloor * remainingAllocation
    // Simplifies to: pnl <= activeFloor (when remainingAllocation > 0)
    if (activeFloor > -Infinity && remainingAllocation > 0 && pnl <= activeFloor) {
      const effectivePnl = pnl * remainingAllocation;
      const detail =
        trigger.unit === "percent"
          ? `Profit action: stop adjusted to ${formatPercent(activeFloor / scale)} ($${formatMoney(toMoneyField(activeFloor, "steps.stopAt"))}) at max P&L $${runningMaxPnl.toFixed(2)}, hit at $${pnl.toFixed(2)} (remaining ${(remainingAllocation * 100).toFixed(0)}%)`
          : `Profit action: stop adjusted to $${formatMoney(toMoneyField(activeFloor, "steps.stopAt"))} at max P&L $${runningMaxPnl.toFixed(2)}, hit at $${pnl.toFixed(2)} (remaining ${(remainingAllocation * 100).toFixed(0)}%)`;

      return {
        fireEvent: {
          type: "profitAction",
          firedAt: point.timestamp,
          pnlAtFire: effectivePnl,
          index: i,
          detail,
        },
        partialCloses,
        evaluated: i + 1,
      };
    }
  }

  return { fireEvent: null, partialCloses, evaluated: pnlPath.length };
}

// ---------------------------------------------------------------------------
// evaluateTrigger
// ---------------------------------------------------------------------------

/**
 * Evaluate a single trigger against the full P&L path.
 * Returns the first point where it fires, or null. `count` receives the number of
 * points at which the condition was really compared.
 *
 * For a leg group, `pnlPath` and `legs` hold the group only and `position` the
 * whole position (same points): positionDelta always reads the whole position's
 * net delta, so it needs every leg of it, not only the group's, and legIndex
 * counts the position's legs.
 */
export function evaluateTrigger(
  trigger: ExitTriggerConfig,
  pnlPath: PnlPoint[],
  legs: ReplayLeg[],
  count: EvaluationCount = { evaluated: 0 },
  position?: { pnlPath: PnlPoint[]; legs: ReplayLeg[] },
): TriggerFireEvent | null {
  if (pnlPath.length === 0) return null;

  const { type, threshold } = trigger;

  // State for triggers that track running values
  let runningMaxPnl = -Infinity;
  let profitTargetHits = 0;
  let initialSLRatio: number | null = null;
  let firstUnderlyingPrice: number | null = null;
  let firstVixPrice: number | null = null;
  let firstVix9dPrice: number | null = null;
  // The starting point of a move counts once a second point has been compared with it.
  let baselinePoints = 0;
  const startMoveAt = (index: number): void => {
    baselinePoints = 1;
    if (index > 0) count.measuredFrom = pnlPath[index].timestamp;
  };

  for (let i = 0; i < pnlPath.length; i++) {
    const point = pnlPath[i];
    const pnl = point.strategyPnl;

    // Update running max for trailingStop
    if (pnl > runningMaxPnl) runningMaxPnl = pnl;

    let fired = false;
    let detail: string | undefined;
    // Set where a condition is really compared, so a case that gives up counts nothing.
    let evaluated = false;

    switch (type) {
      case "profitTarget": {
        // unit='percent' requires entryCost; if missing, cannot compute — no fire
        if (trigger.unit === "percent" && trigger.entryCost == null) break;
        const requiredHits = trigger.requiredHits ?? 2;
        // The threshold enters the money domain where it is DERIVED, so the
        // figure reported below is the figure compared against.
        const ptThresholdMoney =
          trigger.unit === "percent"
            ? thresholdFromEntryCost(
                toMoneyField(Math.abs(trigger.entryCost!), "entry cost"),
                threshold,
                "threshold",
              )
            : toMoneyField(threshold, "threshold");
        evaluated = true;
        if (pnl >= fromMoney(ptThresholdMoney)) {
          if (point.allLegsSync !== false) profitTargetHits++;
          if (profitTargetHits < requiredHits) break;
          fired = true;
          detail =
            trigger.unit === "percent"
              ? `P&L $${pnl.toFixed(2)} >= ${formatPercent(threshold)} of $${formatMoney(toMoneyField(Math.abs(trigger.entryCost!), "entry cost"))} ($${formatMoney(ptThresholdMoney)})`
              : `P&L $${pnl.toFixed(2)} >= target $${formatMoney(ptThresholdMoney)}`;
        } else if (point.allLegsSync !== false) {
          profitTargetHits = 0;
        }
        break;
      }

      case "stopLoss": {
        // Normalize negative threshold — users may pass -2 meaning "stop at $2 loss"
        const absThreshold = Math.abs(threshold);
        // unit='percent' requires entryCost; if missing, cannot compute — no fire
        if (trigger.unit === "percent" && trigger.entryCost == null) break;
        // Derived in the money domain for the same reason: a 1% stop on a $35
        // entry cost is thirty-five cents, and a position at exactly -$0.35 has
        // reached the stop the caller was shown.
        const slThresholdMoney =
          trigger.unit === "percent"
            ? thresholdFromEntryCost(
                toMoneyField(Math.abs(trigger.entryCost!), "entry cost"),
                absThreshold,
                "threshold",
              )
            : toMoneyField(absThreshold, "threshold");
        evaluated = true;
        if (pnl <= -fromMoney(slThresholdMoney)) {
          fired = true;
          detail =
            trigger.unit === "percent"
              ? `P&L $${pnl.toFixed(2)} <= -${formatPercent(absThreshold)} of $${formatMoney(toMoneyField(Math.abs(trigger.entryCost!), "entry cost"))} (-$${formatMoney(slThresholdMoney)})`
              : `P&L $${pnl.toFixed(2)} <= stop -$${formatMoney(slThresholdMoney)}`;
        }
        break;
      }

      case "trailingStop": {
        // unit='percent' requires entryCost; if missing, cannot compute — no fire
        if (trigger.unit === "percent" && trigger.entryCost == null) break;
        // The peak must be a real amount rather than the unarmed sentinel before
        // the exact P&L drop can be compared with the validated trail.
        const trailArmed = Number.isFinite(runningMaxPnl);
        const dropdownMoney = trailArmed
          ? addMoney(
              toMoneyField(runningMaxPnl, "running maximum P&L"),
              -toMoneyField(pnl, "P&L"),
              "P&L dropdown",
            )
          : 0;
        const trailMoney =
          trigger.unit === "percent"
            ? thresholdFromEntryCost(
                toMoneyField(Math.abs(trigger.entryCost!), "entry cost"),
                threshold,
                "threshold",
              )
            : toMoneyField(trigger.trailAmount ?? threshold, "trailAmount");
        evaluated = trailArmed;
        if (trailArmed && moneyAtLeast(dropdownMoney, trailMoney)) {
          const dropdown = fromMoney(dropdownMoney);
          fired = true;
          detail = `Dropdown $${dropdown.toFixed(2)} from max $${runningMaxPnl.toFixed(2)} >= trail $${formatMoney(trailMoney)}`;
        }
        break;
      }

      case "profitAction": {
        // Delegate to evaluateProfitAction for the full path evaluation
        // (evaluateTrigger is called point-by-point in the loop, but profitAction
        //  needs full-path context for partial close tracking, so we handle it
        //  by breaking out of the loop and evaluating the full path at once.)
        const paResult = evaluateProfitAction(trigger, pnlPath, legs);
        count.evaluated = paResult.evaluated;
        return paResult.fireEvent;
      }

      case "dteExit": {
        if (!trigger.expiry) break;
        const pointDate = parseDate(extractDate(point.timestamp));
        const expiryDate = parseDate(trigger.expiry);
        const dte = calendarDaysBetween(pointDate, expiryDate);
        // Only fire if point is before/on expiry
        evaluated = pointDate <= expiryDate;
        if (evaluated && dte <= threshold) {
          fired = true;
          detail = `DTE ${dte} <= threshold ${threshold}`;
        }
        break;
      }

      case "ditExit": {
        if (!trigger.openDate) break;
        const pointDate = parseDate(extractDate(point.timestamp));
        const openDate = parseDate(trigger.openDate);
        const dit = calendarDaysBetween(openDate, pointDate);
        evaluated = true;
        if (dit >= threshold) {
          fired = true;
          detail = `DIT ${dit} >= threshold ${threshold}`;
        }
        break;
      }

      case "clockTimeExit": {
        const clockTime = trigger.clockTime ?? "15:00";
        const pointTime = extractTime(point.timestamp);
        evaluated = true;
        if (pointTime >= clockTime) {
          fired = true;
          detail = `Time ${pointTime} >= ${clockTime}`;
        }
        break;
      }

      case "underlyingPriceMove": {
        if (!trigger.underlyingPrices) break;
        const price = trigger.underlyingPrices.get(point.timestamp);
        if (price == null) break;
        if (firstUnderlyingPrice === null) {
          firstUnderlyingPrice = price;
          startMoveAt(i);
          break; // Can't compute move on first price
        }
        const pctMove = ((price - firstUnderlyingPrice) / firstUnderlyingPrice) * 100;
        evaluated = true;
        if (Math.abs(pctMove) >= threshold) {
          fired = true;
          detail = `Underlying moved ${pctMove.toFixed(2)}% (threshold ${threshold}%)`;
        }
        break;
      }

      case "positionDelta": {
        const netDelta = position
          ? knownNetDelta(position.pnlPath[i], position.legs)
          : knownNetDelta(point, legs);
        if (netDelta == null) break;
        evaluated = true;
        if (trigger.exitAbove != null) {
          if (netDelta > trigger.exitAbove) {
            fired = true;
            detail = `Net delta ${netDelta.toFixed(4)} > exitAbove ${trigger.exitAbove}`;
          }
        } else if (trigger.exitBelow != null) {
          if (netDelta < trigger.exitBelow) {
            fired = true;
            detail = `Net delta ${netDelta.toFixed(4)} < exitBelow ${trigger.exitBelow}`;
          }
        } else if (Math.abs(netDelta) >= threshold) {
          fired = true;
          detail = `Net delta ${netDelta.toFixed(4)} >= threshold ${threshold}`;
        }
        break;
      }

      case "perLegDelta": {
        if (!point.legGreeks) break;
        if (trigger.legIndex != null) {
          // Target a specific leg, counted over the whole position's legs
          const at = position ? position.pnlPath[i] : point;
          const leg = (position ? position.legs : legs)[trigger.legIndex];
          if (trigger.legIndex >= (at.legGreeks?.length ?? 0)) break;
          const rawDelta = legDeltaAt(at, trigger.legIndex, leg);
          if (rawDelta == null) break;
          evaluated = true;
          const legDelta = adjustLegDeltaForPosition(rawDelta, leg);
          if (trigger.exitAbove != null) {
            if (legDelta > trigger.exitAbove) {
              fired = true;
              detail = `Leg ${trigger.legIndex} delta ${legDelta.toFixed(4)} > exitAbove ${trigger.exitAbove}`;
            }
          } else if (trigger.exitBelow != null) {
            if (legDelta < trigger.exitBelow) {
              fired = true;
              detail = `Leg ${trigger.legIndex} delta ${legDelta.toFixed(4)} < exitBelow ${trigger.exitBelow}`;
            }
          } else {
            // legIndex set but no directional fields — use abs() on that single leg
            if (Math.abs(legDelta) >= threshold) {
              fired = true;
              detail = `Leg ${trigger.legIndex} delta ${legDelta.toFixed(4)} >= threshold ${threshold}`;
            }
          }
        } else {
          // No legIndex — iterate all legs with abs() (backward compat)
          // A leg with a delta can still fire, but the point counts only with every leg's.
          evaluated = !point.legGreeks.some((_, li) => legDeltaAt(point, li, legs[li]) == null);
          for (let li = 0; li < point.legGreeks.length; li++) {
            const rawDelta = legDeltaAt(point, li, legs[li]);
            if (rawDelta == null) continue;
            const legDelta = adjustLegDeltaForPosition(rawDelta, legs[li]);
            if (Math.abs(legDelta) >= threshold) {
              fired = true;
              const legNumber = position ? position.legs.indexOf(legs[li]) : li;
              detail = `Leg ${legNumber} delta ${legDelta.toFixed(4)} >= threshold ${threshold}`;
              break;
            }
          }
        }
        break;
      }

      case "vixMove": {
        if (!trigger.vixPrices) break;
        const vix = trigger.vixPrices.get(point.timestamp);
        if (vix == null) break;
        if (firstVixPrice === null) {
          firstVixPrice = vix;
          startMoveAt(i);
          break;
        }
        const pctMove = ((vix - firstVixPrice) / firstVixPrice) * 100;
        evaluated = true;
        if (Math.abs(pctMove) >= threshold) {
          fired = true;
          detail = `VIX moved ${pctMove.toFixed(2)}% (threshold ${threshold}%)`;
        }
        break;
      }

      case "vix9dMove": {
        if (!trigger.vix9dPrices) break;
        const vix9d = trigger.vix9dPrices.get(point.timestamp);
        if (vix9d == null) break;
        if (firstVix9dPrice === null) {
          firstVix9dPrice = vix9d;
          startMoveAt(i);
          break;
        }
        const pctMove = ((vix9d - firstVix9dPrice) / firstVix9dPrice) * 100;
        evaluated = true;
        if (Math.abs(pctMove) >= threshold) {
          fired = true;
          detail = `VIX9D moved ${pctMove.toFixed(2)}% (threshold ${threshold}%)`;
        }
        break;
      }

      case "vix9dVixRatio": {
        if (!trigger.vixPrices || !trigger.vix9dPrices) break;
        const vix = trigger.vixPrices.get(point.timestamp);
        const vix9d = trigger.vix9dPrices.get(point.timestamp);
        if (vix == null || vix9d == null || vix === 0) break;
        const ratio = vix9d / vix;
        // If threshold >= 1, fire when ratio >= threshold (contango deepening)
        // If threshold < 1, fire when ratio <= threshold (backwardation)
        evaluated = true;
        const crosses = threshold >= 1 ? ratio >= threshold : ratio <= threshold;
        if (crosses) {
          fired = true;
          detail = `VIX9D/VIX ratio ${ratio.toFixed(4)} crossed threshold ${threshold}`;
        }
        break;
      }

      case "slRatioThreshold": {
        const sw = trigger.spreadWidth ?? 0;
        const ct = trigger.contracts ?? 1;
        const mp = trigger.multiplier ?? 100;
        if (sw === 0) break;
        const slRatio = computeSLRatio(point, legs, sw, ct, mp);
        evaluated = true;
        if (slRatio >= threshold) {
          fired = true;
          detail = `S/L ratio ${slRatio.toFixed(4)} >= threshold ${threshold}`;
        }
        break;
      }

      case "slRatioMove": {
        const sw = trigger.spreadWidth ?? 0;
        const ct = trigger.contracts ?? 1;
        const mp = trigger.multiplier ?? 100;
        if (sw === 0) break;
        const slRatio = computeSLRatio(point, legs, sw, ct, mp);
        if (initialSLRatio === null && typeof trigger.entrySLRatio === "number") {
          initialSLRatio = trigger.entrySLRatio;
        }
        if (initialSLRatio === null) {
          initialSLRatio = slRatio;
          startMoveAt(i);
          break; // Can't compute change on first point
        }
        if (initialSLRatio === 0) break; // No change can be measured from zero
        evaluated = true;
        const pctMove = computeSLRatioMove(initialSLRatio, slRatio);
        if (crossesDirectionalMove(pctMove, threshold)) {
          fired = true;
          detail = `S/L ratio moved ${(pctMove * 100).toFixed(2)}% from initial ${initialSLRatio.toFixed(4)} to ${slRatio.toFixed(4)} (threshold ${(threshold * 100).toFixed(2)}%)`;
        }
        break;
      }
    }

    if (evaluated) {
      count.evaluated += 1 + baselinePoints;
      baselinePoints = 0;
    }
    if (fired) {
      return {
        type,
        firedAt: point.timestamp,
        pnlAtFire: pnl,
        index: i,
        detail,
      };
    }
  }

  return null;
}

/** Why points of a trigger could not be evaluated. */
const NOT_EVALUATED: Partial<Record<TriggerType, string>> = {
  positionDelta: "a leg had no delta",
  perLegDelta: "a leg had no delta",
  underlyingPriceMove: "points without an underlying minute price do not count",
  vixMove: "points without a VIX minute price do not count",
  vix9dMove: "points without a VIX9D minute price do not count",
  vix9dVixRatio: "points without both a VIX9D and a VIX minute price do not count",
  slRatioMove: "the S/L ratio started at 0",
};
const PRICE_MOVES = new Set<TriggerType>(["underlyingPriceMove", "vixMove", "vix9dMove"]);

function checkOf(
  trigger: ExitTriggerConfig,
  triggerIndex: number,
  pnlPath: PnlPoint[],
  event: TriggerFireEvent | null,
  count: EvaluationCount,
): TriggerCheck {
  const { type } = trigger;
  const { evaluated } = count;
  // After its expiry date a dteExit has nothing left to count down to.
  const expected = event
    ? event.index + 1
    : type === "dteExit" && trigger.expiry
      ? pnlPath.filter((p) => extractDate(p.timestamp) <= trigger.expiry!).length
      : pnlPath.length;
  const status = event
    ? "fired"
    : evaluated === 0
      ? "notChecked"
      : evaluated < expected
        ? "partlyChecked"
        : "notFired";

  let note: string | undefined;
  if (evaluated < expected || status === "notChecked") {
    const how =
      status === "notChecked"
        ? "was not checked"
        : status === "fired"
          ? "fired but was not checked at every point before"
          : "was only partly checked";
    const why =
      status === "notChecked" && PRICE_MOVES.has(type)
        ? "a move needs stored minute prices at two points or more"
        : (NOT_EVALUATED[type] ?? "it could not be evaluated");
    note =
      `${type} (triggers[${triggerIndex}]) ${how}: ${evaluated} of ${expected} points evaluated ` +
      `(${why}).`;
    if (count.measuredFrom && status !== "notChecked") {
      note += ` Its move is measured from ${count.measuredFrom}, not from the first point.`;
    }
  }
  return { triggerIndex, type, status, evaluated, expected, ...(note ? { note } : {}) };
}

/** Run every trigger over one path: the whole position's or a leg group's. */
function runTriggers(
  triggers: ExitTriggerConfig[],
  pnlPath: PnlPoint[],
  legs: ReplayLeg[],
  position?: { pnlPath: PnlPoint[]; legs: ReplayLeg[] },
): { events: TriggerFireEvent[]; checks: TriggerCheck[] } {
  const events: TriggerFireEvent[] = [];
  const checks = triggers.map((trigger, triggerIndex) => {
    const count: EvaluationCount = { evaluated: 0 };
    const event = evaluateTrigger(trigger, pnlPath, legs, count, position);
    if (event) events.push(event);
    return checkOf(trigger, triggerIndex, pnlPath, event, count);
  });
  events.sort((a, b) => a.index - b.index);
  return { events, checks };
}

/** The released `skippedPoints` field: a view on the delta triggers' counts. */
function skippedDeltaPoints(checks: TriggerCheck[]): ExitTriggerResult["skippedPoints"] {
  const skipped = checks
    .filter((c) => c.type === "positionDelta" || c.type === "perLegDelta")
    .map((c) => ({ type: c.type, points: c.expected - c.evaluated }))
    .filter((c) => c.points > 0);
  return skipped.length > 0 ? skipped : undefined;
}

/** What the counts allow to be said when nothing fired. */
function nothingFired(checks: TriggerCheck[], points: number, own: boolean): string {
  if (checks.length === 0) return "No triggers were given.";
  if (checks.every((c) => c.status === "notChecked")) return "No trigger could be checked.";
  const across = ` across ${points} data points.`;
  if (checks.some((c) => c.status !== "notFired")) {
    return `No trigger fired where it could be checked${across}`;
  }
  return own ? `None of its own triggers fired${across}` : `No triggers fired${across}`;
}

function checkNotes(checks: TriggerCheck[]): string {
  return checks.map((c) => (c.note ? ` ${c.note}` : "")).join("");
}

/** Compare the first trigger's P&L with the last point at or before the actual exit. */
function compareActualExit(
  pnlPath: PnlPoint[],
  actualExitTimestamp: string | undefined,
  first: TriggerFireEvent | null,
): ExitTriggerResult["actualExit"] {
  if (!actualExitTimestamp || !first) return undefined;
  const point = pnlPath.filter((p) => p.timestamp <= actualExitTimestamp).pop();
  if (!point) return undefined;
  const pnlDifference = fromMoney(
    addMoney(
      toMoneyField(first.pnlAtFire, "trigger P&L"),
      -toMoneyField(point.strategyPnl, "actual exit P&L"),
      "exit P&L difference",
    ),
  );
  return { timestamp: point.timestamp, pnl: point.strategyPnl, pnlDifference };
}

// ---------------------------------------------------------------------------
// computeGroupPnl
// ---------------------------------------------------------------------------

/**
 * Compute per-group P&L at each timestamp from leg prices.
 * groupPnl[t] = sum over legIndices of (legPrices[i] - entryPrice[i]) * quantity[i] * multiplier[i]
 */
function computeGroupPnl(pnlPath: PnlPoint[], legs: ReplayLeg[], legIndices: number[]): number[] {
  return pnlPath.map((point) => {
    let groupPnlMoney: Money = 0;
    for (const idx of legIndices) {
      if (idx < legs.length && idx < point.legPrices.length) {
        const leg = legs[idx];
        const markPrice = point.legPrices[idx];
        groupPnlMoney = addMoney(
          groupPnlMoney,
          legPnlMoney(markPrice, leg.entryPrice, leg.quantity, leg.multiplier),
          "leg group P&L",
        );
      }
    }
    return fromMoney(groupPnlMoney);
  });
}

// ---------------------------------------------------------------------------
// analyzeExitTriggers
// ---------------------------------------------------------------------------

/**
 * Run all triggers against the P&L path, find first-to-fire,
 * compute actual exit comparison, and evaluate leg group triggers.
 */
export function analyzeExitTriggers(config: {
  pnlPath: PnlPoint[];
  legs: ReplayLeg[];
  triggers: ExitTriggerConfig[];
  actualExitTimestamp?: string;
  legGroups?: LegGroupConfig[];
}): {
  overall: ExitTriggerResult;
  legGroups?: LegGroupResult[];
} {
  const { pnlPath, legs, triggers, actualExitTimestamp, legGroups } = config;

  const { events: fireEvents, checks } = runTriggers(triggers, pnlPath, legs);
  const allPartialCloses = triggers
    .filter((t) => t.type === "profitAction")
    .flatMap((t) => evaluateProfitAction(t, pnlPath, legs).partialCloses);
  const firstToFire = fireEvents[0] ?? null;
  const actualExit = compareActualExit(pnlPath, actualExitTimestamp, firstToFire);

  // Build summary
  let summary: string;
  if (!firstToFire) {
    // With leg groups this speaks for the whole position's own triggers only.
    const own = !!legGroups?.length;
    summary = (own ? "Whole position: " : "") + nothingFired(checks, pnlPath.length, own);
  } else if (actualExit) {
    // Zero is neither better nor worse. Reporting an identical exit as "$0.00
    // worse" is a false statement about the trade.
    const betterWorse =
      actualExit.pnlDifference > 0 ? "better" : actualExit.pnlDifference < 0 ? "worse" : "the same";
    summary =
      `${firstToFire.type} fired at ${firstToFire.firedAt} (P&L $${firstToFire.pnlAtFire.toFixed(2)}). ` +
      `Actual exit at ${actualExit.timestamp} (P&L $${actualExit.pnl.toFixed(2)}). ` +
      `Trigger was ${
        actualExit.pnlDifference === 0
          ? "the same"
          : `$${Math.abs(actualExit.pnlDifference).toFixed(2)} ${betterWorse}`
      }.`;
  } else {
    summary =
      `${firstToFire.type} fired first at ${firstToFire.firedAt} (P&L $${firstToFire.pnlAtFire.toFixed(2)}). ` +
      `${fireEvents.length} trigger(s) fired total.`;
  }
  summary += checkNotes(checks);

  const overall: ExitTriggerResult = {
    triggers: fireEvents,
    firstToFire,
    actualExit,
    partialCloses: allPartialCloses.length > 0 ? allPartialCloses : undefined,
    checks,
    skippedPoints: skippedDeltaPoints(checks),
    summary,
  };

  // Leg group evaluation
  let legGroupResults: LegGroupResult[] | undefined;
  if (legGroups && legGroups.length > 0) {
    legGroupResults = legGroups.map((group) => {
      const groupPnlArr = computeGroupPnl(pnlPath, legs, group.legIndices);

      // Build a synthetic PnlPoint[] for this group with groupPnl as strategyPnl
      const groupPath: PnlPoint[] = pnlPath.map((point, idx) => ({
        ...point,
        strategyPnl: groupPnlArr[idx],
        // Filter legPrices/legGreeks to only this group's legs
        legPrices: group.legIndices.map((li) => point.legPrices[li] ?? 0),
        legGreeks: point.legGreeks ? group.legIndices.map((li) => point.legGreeks![li]) : undefined,
      }));

      // Build group legs subset
      const groupLegs = group.legIndices.map((li) => legs[li]);

      const { events, checks: groupChecks } = runTriggers(group.triggers, groupPath, groupLegs, {
        pnlPath,
        legs,
      });
      const first = events[0] ?? null;
      const headline = first
        ? `${first.type} fired at ${first.firedAt} (group P&L $${first.pnlAtFire.toFixed(2)}).`
        : nothingFired(groupChecks, pnlPath.length, true);

      return {
        label: group.label,
        result: {
          triggers: events,
          firstToFire: first,
          actualExit: compareActualExit(groupPath, actualExitTimestamp, first),
          checks: groupChecks,
          skippedPoints: skippedDeltaPoints(groupChecks),
          summary: `${group.label}: ${headline}${checkNotes(groupChecks)}`,
        },
        groupPnl: groupPnlArr,
      };
    });
  }

  return {
    overall,
    legGroups: legGroupResults,
  };
}
