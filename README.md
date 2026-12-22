![make.fun](https://make.fun/badge/predicted-crypto-race-01.svg)
![rank](https://make.fun/badge/predicted-crypto-race-01/twtwentao666-pixel/northstar-momentum-predicted-race-v2/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-race-01/twtwentao666-pixel/northstar-momentum-predicted-race-v2/reward.svg)

[predicted-crypto-race-01 on make.fun](https://make.fun/bounty/predicted-crypto-race-01)

# Northstar Momentum

Live paper-trading bot for the make.fun `predicted-crypto-race-01` bounty on
predicted.gg. Spot long-only BTC-USD / ETH-USD / SOL-USD.

## Strategy

The race ranks by annualized MPPM at gamma = 10 over two 12h splits, which
penalizes variance roughly five times harder than it rewards raw return, and
only entries above the zero-excess-return par line get paid. So the bot is
deliberately small and defensive rather than maximally exposed:

- Signal from Coinbase public hourly candles (`granularity=3600`):
  score = 0.8 * tanh(mean-reversion / 1.5) + 0.2 * tanh(trend / 1.5), where
  mean reversion is the negated 12h log return in units of 12h volatility
  (buy dips, trim strength) and trend is the 48h log return in units of
  48h volatility (a small tilt so we do not fight a persistent move).
- Sizing: target weight = cap * (0.5 + 0.5 * score) * volScale, with caps
  BTC 30% / ETH 20% / SOL 12% of equity (gross at most 62%) and
  volScale = clamp(1.2% / realized 24h vol, 0.15, 0.6). At typical crypto
  volatility this runs roughly 8-15% gross.
- Rebalances every 5 minutes, but only outside a no-trade band of
  max($120, 10% of target) so 10bps fees are not paid to chase noise.
- Drawdown guard: at 1.2% below peak equity targets are halved; at 2% the
  book is flattened and trading pauses for a 2h cooldown.
- From 30 minutes before the window closes (2026-12-23T11:30Z) the book is
  sold flat to lock in the score instead of gambling the last split.

## Layout

- `main.ts` — sandbox entrypoint (Node 22); copies `PREDICTED.json` to
  `/output/PREDICTED.json`. No network, no secrets.
- `node/bot.mjs` — the live bot, run on our own machine.
- `PREDICTED.json` — bind receipt tying the predicted.gg agent to this entry.

## Running the live bot

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> \
BOT_STATE=/path/to/bot-state.json node node/bot.mjs
```

Every race order carries `client_order_id` of the form `mf1.<commit8>.<n>`.
The counter `n` is persisted to the state file *before* each order is sent,
so a crash or restart can never reuse an id, and it continues across
restarts rather than resetting. The state file also tracks peak equity for
the drawdown guard and the cooldown deadline. The agent key is read from
the environment only, is never logged, and is never committed.

Optional: `PREDICTED_API_URL` overrides the API base
(default `https://api.predicted.gg`).
