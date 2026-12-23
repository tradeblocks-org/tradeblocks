# Exit triggers: inputs that were ignored now work or are refused

**Calls that give another result.** `analyze_exit_triggers` accepted `legIndex`,
`exitAbove` and `exitBelow` but did not use them, on the whole position and inside
`leg_groups`. A `positionDelta` or `perLegDelta` trigger with one of them was
evaluated on `threshold` alone; with the usual `threshold: 0` it fired at the first
point with a delta. Rerun any analysis that used them. `batch_exit_analysis` already
used them.

**Calls that now return an error**, in both tools unless noted:

- `exitAbove` or `exitBelow` together with a `threshold` other than 0. The bound
  replaces `threshold`, which may now be left out.
- `exitAbove` and `exitBelow` in one trigger. Use two triggers.
- `perLegDelta` with a bound but no `legIndex`.
- `legIndex` on a trigger other than `perLegDelta`, or a bound on a trigger other than
  `positionDelta` and `perLegDelta`.
- A `legIndex` that is negative or not a whole number. In `analyze_exit_triggers` also
  one that the position, or the leg group that uses it, does not have.
- `leg_groups` in `batch_exit_analysis`. It had no effect on the results. Use
  `analyze_exit_triggers` on one trade at a time.

Inside a leg group, `legIndex` counts the position's legs, like `leg_indices`. The
trigger text of a leg-group `perLegDelta` now names the leg by that number too.
