# Replay Greeks: say when archive quotes were taken

Quotes that do not name their provider, such as an imported ThetaData archive, keep the
underlying minute bar's mark for replay Greeks, because TradeBlocks cannot tell when in the
minute they were taken. The new server setting `TRADEBLOCKS_UNKNOWN_QUOTE_TIMING=start`
states that they were taken at the start of the minute. They are then paired with the
minute bar's open, like ThetaData quotes fetched per contract, and the replay notes say so.

Without the setting nothing changes. Do not set it if the same store also holds Massive
quotes, which are the last of the minute and do not always name their provider. A value
other than `start` is refused.
