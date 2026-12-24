# Replays and exit tools stop at an early close

Stored option quotes run to 16:00 ET also on days the market closed at 13:00, with the last
quote repeated. `replay_trade`, `analyze_exit_triggers`, `decompose_greeks`,
`get_greeks_attribution` and `batch_exit_analysis` used those rows: a 15:45 exit was filled at a price nobody could
trade at, and the path ended at 16:00.

**Results change for trades held on such a day,** usually 3 July, the day after
Thanksgiving and 24 December. Quotes after 13:00 ET are no longer used there. The result
names the days in `earlyCloses`, and `replay_trade` says when an entry or exit was asked for
after the close. SPX options trade until 13:15 on such a day; those 15 minutes are not used. All other days give the same result as before.

A replay with a day outside the exchange calendar (2013 to 2030) is now an error, because
it is not known when that session closed.
