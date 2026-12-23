# Statistics: capital basis, P&L without the best days, yearly returns

`get_statistics` and `get_period_returns` take an optional `capitalBasis`:
`fixed` divides every return and drawdown by the same amount. `compounding`
divides a return by the amount plus all earlier P&L, and a drawdown by the
equity peak it falls from; its largest percentage fall can be a different one
than the largest dollar fall. Earlier P&L includes what was realized before a
`year`, `dateRange` or `startDate` filter, reported as `plBeforeWindow`, so a
filtered year shows the same return as in the full report. `get_statistics`
adds the total return and the drawdown on that basis. With `topDays` (for example `[1, 5, 10]`),
`get_statistics` also reports net P&L without the best N days, the share of
total P&L those days carry, and the share of calendar years with positive net
P&L, so a result that hangs on a few days is visible at a glance.
`get_period_returns` gains `period: "yearly"` and, with a capital basis, a
`returnPct` per period. Without the new inputs both tools respond exactly as
before.
