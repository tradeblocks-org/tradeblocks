# Exit Analysis & Replay: Explicit-Leg Entry and Close Clock Boundaries

In explicit-leg (hypothetical) mode, `analyze_exit_triggers` accepted `open_date`
and `close_date` without `open_time` or `close_time`, and `replay_trade` accepted
`open_time` without `close_time`. As a result, explicit-leg exit analysis
screened every available minute bar on `open_date` through `close_date` — allowing
triggers to fire on pre-entry or post-close marks — without disclosing that entry
or close clocks were absent. In addition, when every retained bar in
`replay_trade` fell strictly after `tradeCloseTimestamp` (`truncIdx === 0`),
close-time truncation skipped slicing and silently returned post-close bars.

`analyze_exit_triggers` now accepts optional `open_time` and `close_time`
(`HH:MM ET`) and forwards both to `replay_trade`, and `replay_trade` now accepts
optional `close_time` (`HH:MM ET`) in hypothetical mode (applied when `close_at`
is `"trade"`, the default). When no usable option quotes exist at or before the
close timestamp, `replay_trade` now returns an explicit error instead of
returning post-close bars.

When `analyze_exit_triggers` is called in explicit-leg mode and `open_time`
and/or `close_time` is omitted, the tool keeps its existing full-day P&L path
and trigger outputs for backward compatibility and adds an explicit `clockNote`
field (also appended to the text summary) naming the omitted clock(s). When both
clocks are supplied, `clockNote` is omitted.

What changes: explicit-leg `analyze_exit_triggers` and `replay_trade` callers
can now bound the evaluation window to `[open_time, close_time]` (`HH:MM ET`),
empty post-close windows fail loudly, and explicit-leg `analyze_exit_triggers`
calls that omit either clock receive a `clockNote` disclosure.

What does not change: tradelog mode (`block_id` + `trade_index`) retains its
existing behavior, auto-resolving entry and close times from the trade log with
no `clockNote`. Existing explicit-leg callers that omit `open_time` and
`close_time` continue to parse under strict argument validation and produce the
same P&L path and trigger evaluations.
