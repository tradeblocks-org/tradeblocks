# The underlying's price at entry and exit is available in SQL

Option Omega's trade log holds the price of the underlying at entry (`Opening Price`) and at
exit (`Closing Price`). The import read both but did not store them, so a query about how far
the market moved during a trade needed separate price bars. `trades.trade_data` now has
`underlying_price_opened` and `underlying_price_closed`. They are empty when the log does not
have them.

Existing blocks are read again once from their CSV files on the next access; nothing has to be
imported again.
