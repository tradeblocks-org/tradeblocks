# A repeat download no longer removes stored market data

Downloading or importing a day again used to replace what was stored, even when less
came back: 5 minutes of a contract could erase its other 385, and a daily bar could
replace a whole day of minute bars. In Parquet storage, quotes and spot bars now merge
by minute. A new value replaces the same minute; everything else stays.

**What works differently**

- Data from another source (vendor, quote type or bar size) replaces a contract or day
  only when it covers every stored minute. Otherwise the stored data stays, the rest is
  saved, and the call ends with status `error` naming what was refused. `fetch_bars`
  with its default `1d` onto stored minute bars is such a case.
- `import_flat_file` merges quotes and spot bars. Use the new `on_existing: "replace"`
  to replace a partition, for example to take out a bad minute; it logs what it removed.
- A replacement with fewer than half of the stored rows is now refused for spot bars
  too, not only for quotes.
- `import_market_csv` and `import_from_database` carry on after a refused day, recompute
  indicators for the days they saved, and end as an error that lists the refused days.
- Two programs writing the same file on one machine now wait for each other. Their locks
  are in a new folder beside the market folder, `market.locks`; do not sync it.

**Before upgrading,** stop every program that writes market data, including running MCP
servers. An old and a new version do not see each other's locks.

See "Repeat writes never remove stored minutes" in `docs/market-data.md`.
