# A short or doubled option chain no longer replaces a good one

A chain download or import used to replace the stored day whatever it held: a single
contract could replace a full chain, and a contract listed twice was stored twice.

- Exact copies of a contract are dropped. A contract that arrives twice with different
  details is not taken, and its stored row stays.
- An answer without any contract on a trading day ends as an error. It used to pass
  silently.
- A chain with under half the distinct contracts stored for that day is refused.
- A chain with under half the distinct contracts of the previous stored session is saved,
  but the call ends as an error that names the day. `import_option_archive` lists such a
  day in `days.errors`, also when the selection is narrow on purpose.
- Days without trading are never written. `fetch_chain` skips them inside a range and
  lists them in `details.nonTradingDays`.

Chains that are already stored are not changed. See "Option chains" in
`docs/market-data.md`.
