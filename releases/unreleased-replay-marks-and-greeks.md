# Trade replay: no-bid wings, Greeks and delta exits

**Existing results can change.** Rerun a replay, attribution or exit study before
comparing it with one made on 4.7.1 or earlier. This affects `replay_trade`,
`analyze_exit_triggers`, `batch_exit_analysis`, `decompose_greeks` and
`get_greeks_attribution`:

- **Marks on no-bid minutes.** A far out-of-the-money leg is often quoted bid 0 /
  ask 0.05 all day. Such a leg used to refuse the whole trade; now it replays. In
  trades that already replayed, those minutes are now marked at half the ask instead
  of carrying the last price, so P&L paths, MFE, MAE and exit times can move.
- **All Greeks.** They now use the SOFR rate of the trade's open date instead of a
  fixed 4.5%. Where the stored quotes are known to be taken at the start of the
  minute (ThetaData per-contract downloads), the underlying price is the minute
  bar's open instead of `(high + low) / 2`; `pnlPath[].underlyingPrice` shows it.
  In-the-money legs quoted slightly below their lower bound now get estimated
  Greeks instead of none, and the step into expiry is attributed to factors
  instead of the residual.
- **Delta exits.** `positionDelta` and `perLegDelta` used to read a missing delta as
  0, which could hide a breach or fire a false exit. They now skip that point and
  count it. In-the-money legs have a delta of 1 or -1 at 16:00 on their expiry date,
  so a delta exit can now fire there. Changed Greeks also move other delta exits.

Safeguards for uncertain inputs. The notes mentioned here are returned by
`replay_trade` (`notes`), `analyze_exit_triggers` and `decompose_greeks`
(`replayNotes`). `batch_exit_analysis` and `get_greeks_attribution` do not return
them; run `replay_trade` on a trade to see them.

- A no-bid quote is used only when the leg's last two-sided price was at most $0.25,
  or it had none. Otherwise the last price is carried forward and a note says so.
- Quotes that Massive stores are the last of the minute, so they keep the bar's mark
  as underlying price. So do quotes that do not say when in the minute they were
  taken, such as ThetaData bulk downloads and archive imports; a note says so, and
  `spotBasis` in `replay_trade` names the price used.
- A leg quoted below its lower bound by more than 0.05% of the underlying price (at
  least $0.05) gets no Greeks. `replay_trade` flags estimated ones as `adjusted`
  and counts them.
- `batch_exit_analysis` reports `skippedPoints`, so "no trigger" is not read as
  "never breached".
- `positionDelta` in a leg group reads the whole position's net delta. It now also
  skips a point where a leg outside the group has no delta, instead of evaluating
  the partial sum.
- A leg past its expiry date counts as 0 in the delta triggers, so calendars and
  diagonals held past the front expiry are still checked.
