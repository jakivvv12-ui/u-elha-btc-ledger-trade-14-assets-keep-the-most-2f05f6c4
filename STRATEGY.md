# Strategy

The score is final BTC multiplied by one minus the worst drawdown, so this bot trades
selectively and exits quickly rather than chasing every move.

- It tracks the ledger exactly (BigInt pBTC accounting, 0.3% fee per fill, orders fill at
  the next candle's open only when that candle is the very next step), so its sizing and
  position state match the replay.
- Entry: buy 30% of total holdings when an asset's 1.5-hour momentum (close vs the close
  6 candles ago) is above +0.4% and its close is above a 16-period EMA of the last 40
  closes. At most two positions are held at once, which caps drawdown exposure.
- Exit: sell the whole position when the close falls 2.5% below the highest close since
  entry, when 1.5-hour momentum drops below -0.3%, or when the close falls below the EMA.
  After an exit the asset cools down for 4 candles before it can be bought again.
- No new positions are opened after step 278 of the 288-step window: a late buy would pay
  two fees for almost no holding time.
- If no trade has filled after 600 lines, the bot buys 30% on the next up candle so the
  entry always has at least one filled trade of its own.
