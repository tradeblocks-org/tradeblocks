# Missing market data is reported, not read as "no rows"

`getCoverage` of the Parquet spot and minute-quote stores now lists the trading sessions
in the requested range that have no stored file in `missingDates`. It always returned an
empty list before. Weekends, full-day NYSE closures, today and later dates, and dates
outside the built-in 2022-2030 calendar are not listed. A listed session has no file; the
check does not say whether a stored file is complete.

Reading minute quotes, or spot bars in Parquet storage, from a data folder that does not
exist is now an error that names the folder. In Parquet storage the same goes for a folder
that holds no market data at all. Spot reads in DuckDB storage do not have this check.
It used to look like "no rows". A folder that holds other market data still answers "no
rows", and a first import into an empty folder works as before. SQL queries (`run_sql`)
do not have this check: on an empty folder their market tables are simply empty.

Smaller changes:

- When a provider breaks off later in a run, the error also names what was refused before.
- The refusal of a much smaller option chain says how to store it on purpose: move the
  stored file aside first.
- `analyze_exit_triggers` says so when `actual_exit_timestamp` is after an early close and
  therefore has no price.
