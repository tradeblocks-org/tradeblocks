# Greeks attribution of long-held trades is faster and stops when cancelled

`get_greeks_attribution` in summary mode spent nearly all of its time reading option
quotes. Trades held over the same days each read the same day files again. The trades of a
batch now share these reads, and replays no longer load the stored greeks they do not use.
The results are unchanged.

When the client cancels the call or closes the connection, the tool now stops after the
current batch of ten trades. It used to go on to the last trade, which could keep the server
busy for a long time after the client had left.
