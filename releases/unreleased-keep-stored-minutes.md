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
- Two programs writing the same file on one machine now wait for each other.

See "Repeat writes never remove stored minutes" in `docs/market-data.md`.
