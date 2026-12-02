# Emberline — cbBTC 24-hour race bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/uzytry/btc-race-24h-20261201-1800-entry/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/uzytry/btc-race-24h-20261201-1800-entry/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A deterministic trading bot for the make.fun `btc-race-24h-20261201-1800`
competition: it trades Coinbase Wrapped BTC (cbBTC) against USDC on
1-minute bars under the `agent-fun/bars-replay/v1` protocol, starting from
1,000 USDC of paper money, long only, one position at a time. It reads one
JSON line per minute (the bar that just closed, the fills of its previous
orders, and its account) and answers with buy/sell orders that fill at the
next bar's open, paying the 4 bps fee, 2 bps modelled slippage and the
pool's constant-product price impact.

## Strategy

Two modules share the single position slot:

- **Turtle breakout** (the earner). When the close breaks the high of the
  last 150 bars, the bot scales in with three tranches of ~30% of equity on
  consecutive bars while price holds the breakout level, then scales out in
  three tranches when price loses the 90-bar low or falls 1.5% under the
  entry print. Once a run is up 1.2%, a 0.5% retrace from the peak banks a
  third of the position early so a good breakout cannot round-trip to
  nothing in late chop.
- **Dip scalper** (the filler). While flat, a $200 dip buy fires when price
  stretches 1.8× ATR(14) below EMA(20) with RSI(14) under 40 and price
  still at or above 99% of EMA(240) — a stretched dip inside a not-broken
  trend. It takes +0.32%, stops at −0.45%, or gives up after 90 bars; a
  scalp that runs into a 150-bar breakout is promoted to a turtle position.

Risk rails sized for a full day of 1-minute bars: every order is capped so
its modelled price impact stays near 12 bps of pool depth (a $200–$300
fill then costs ~15–20 bps round trip, well under the moves both modules
trade); position size halves once equity drawdown from its peak passes 5%
and new entries stop at 12%; a 5-bar cooldown after each exit limits fee
churn; no fresh position opens in the last 30 bars of the 1,440-bar window,
so the end-of-window flatten cannot eat a just-paid round trip.

## Dev-window result

Graded locally with the kit's own `grade-local` on the published dev
window (1,440 bars): **net PnL +13.31 USDC** after all fees, 33 trades,
max drawdown 0.91%, guardrails met, and the two grading executions
reproduced byte for byte. At doubled fees the same run still nets
+10.09 USDC. Parameters were chosen for a wide plateau rather than a
point optimum: neighbouring lookbacks, stops and scalp sizes all stayed
profitable on the dev window, and both halves of the day were positive in
backtest.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied byte for byte as the kit instructs

Run it the way the grader does: `node main.ts` and speak
newline-delimited JSON on stdin/stdout (hello, then one batch per bar,
then done).
