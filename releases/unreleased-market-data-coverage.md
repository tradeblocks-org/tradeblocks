# Market-data coverage reports missing sessions

`getCoverage` of the Parquet spot and minute-quote stores now lists the trading sessions
in the requested range that have no stored file in `missingDates`. It always returned an
empty list before. Weekends, full-day NYSE closures, today and later dates, and dates
outside the built-in 2022-2030 calendar are not listed. A listed session has no file; the
check does not say whether a stored file is complete.
