# Exit analysis: "did not fire" now means it was checked

`analyze_exit_triggers` and `batch_exit_analysis` accepted inputs they did not use, and
could report that a trigger did not fire when it had never been evaluated. Both tools now
check every input first, and count for each trigger at how many points it was evaluated.

**What the result says.** `analyze_exit_triggers` lists `checks` for the position and per
leg group: fired, not fired, partly checked or not checked, with the points evaluated and
expected. "No triggers fired" is said only when every trigger was evaluated at every
point. The text now includes each leg group's result. `batch_exit_analysis` lists such
triggers per trade in `notFullyChecked` and counts them in its summary. Earlier "No
triggers fired" results of `underlyingPriceMove`, `vixMove`, `vix9dMove` and
`vix9dVixRatio` may only mean that no minute prices were stored.

**Calls that give another result**

- `ditExit` and `dteExit` counted one day too few across the start of daylight saving time
  on a machine in a zone that has it, such as US time.
- `actual_exit_timestamp` is compared with the last point at or before it. When no point
  had exactly that minute, the whole position was compared with its first point.
- `trailingStop` with `unit: "percent"` trails by that fraction of the entry cost. It used
  to read the number as dollars.
- `slRatioMove` that starts from a ratio of 0 is reported as not checked. It used to fire
  on the first change.
- `batch_exit_analysis`: `ditExit` counts from each trade's own open date, the S/L ratio
  triggers use the given `multiplier`, and a trade that cannot answer the policy is listed
  in `skippedTrades` instead of counted as "noTrigger".

**Calls that now return an error**, in both tools unless noted

- A field that the trigger type does not use, such as `trailAmount` on `profitTarget`. It
  used to be accepted and ignored. The exceptions are `unit: "dollar"`, and `threshold` on
  `clockTimeExit` and `profitAction`.
- An unknown key inside a trigger, a `profitAction` step, a leg group, a leg (in
  `analyze_exit_triggers`) or `date_range`.
- `dteExit` without `expiry`, `ditExit` without `openDate` (`analyze_exit_triggers`), S/L
  ratio triggers without `spreadWidth`, and `profitAction` without `steps`.
- `trailAmount` together with a `threshold` other than 0, or with `unit: "percent"`.
- A `threshold` at which the trigger would fire at once or never: 0 or less for
  `trailingStop`, the price, VIX and delta triggers and `slRatioThreshold`, and less than 0
  for `dteExit` and `ditExit`.
- Dates and times that do not exist or are not written as `YYYY-MM-DD` and `HH:MM`,
  including `open_time` and `close_time` in `replay_trade` and `analyze_exit_triggers`. An
  unreadable `close_time` such as `9:35` used to be ignored. Seconds are accepted in these
  two.
- `contracts` below 1, a `multiplier` of 0 or less, and a `limit` or `trade_index` that is
  not a whole number. In `batch_exit_analysis` also an empty `strategy`.
- In `analyze_exit_triggers`: `leg_indices` that are empty, repeated or not in the position,
  two leg groups with the same label,
  a leg with `quantity` 0, an S/L ratio trigger without a short leg, a percentage of an entry
  cost of 0, an `expiry` before or an `openDate` after the first point, and an
  `actual_exit_timestamp` outside the replayed days.
- In `batch_exit_analysis`: `underlyingPriceMove`, `vixMove`, `vix9dMove`, `vix9dVixRatio`
  and `dteExit`, which could not work over many trades, and `openDate` on `ditExit`.
- `skip_quotes` in `replay_trade`, `decompose_greeks` and `get_greeks_attribution`. It never
  had an effect. `get_greeks_attribution` no longer advises changing it.
- `legs` together with `block_id` or `trade_index`, and `open_time` or `close_time` for a
  trade from a block, in `replay_trade` and `analyze_exit_triggers`; `open_date` or
  `close_date` for a trade from a block in `analyze_exit_triggers`; `legs` with a block also
  in `decompose_greeks`.
- `get_greeks_attribution` with `trade_index` in summary mode or `strategy` in instance mode.
