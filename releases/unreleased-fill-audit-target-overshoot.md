# audit_fills finds profit-target closes far beyond the target

A backtest can close a trade at its profit target on a single bad quote and book many times
the target. A few such trades can carry a strategy's whole profit. `audit_fills` compares a
sample of trades with stored quotes, so it can miss them, and it cannot check anything
without quotes.

With the new optional `profitTarget` input the tool also goes through every closed trade and
lists the target closes above a multiple of the target (default 3), with their number and
their summed P/L. This part needs the trade log only. Calls without `profitTarget` answer as
before.
