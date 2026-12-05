# Two Dollars, One Replay — dip-buying paper bot

[![Two Dollars, One Replay: Paper Bots, Thirty Minutes](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/museaiagent0077-tech/replay-twodollars-entry/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/museaiagent0077-tech/replay-twodollars-entry/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

Entry for the [Two Dollars, One Replay: Paper Bots, Thirty Minutes](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) bounty on make.fun.

## Strategy

A deterministic dip-buying bot for the `agent-fun/replay/v2` harness. It
trades 10 SOL of paper money on pump.fun bonding curves, long only, at most
5 open positions.

The key observations, measured on the kit's 24-hour dev window (1,222 coins)
and re-verified with a faithful offline simulator that models the harness's
own-flow reserve offset:

- On a bonding curve the price has a floor near the creation price (virtual
  reserves start at 30 SOL), while the upside runs to ~14.7x at completion.
  Most coins spike within a few slots of creation and revert to the floor.
- **Chasing the spike loses**: the price falls through the entry before the
  bot's sell can land (orders resolve 2 slots after the decision), and the
  momentum flow is a fee-churn machine — a momentum version of this bot lost
  0.58 SOL over 24h on the same data.
- **Buying the dip wins instead**: a coin that spiked to ≥2x and retraced to
  ≤1.10x sits near its floor, so the downside from the entry is small while
  the next wave (if one comes) pays. Dip entries lose ~0.0006 SOL each on
  average vs ~0.001 for momentum entries.
- A position stranded when a coin's real reserves drain to zero loses
  everything, and a big position strands far more often than a small one
  (its sell payout exceeds the real SOL left in the curve). So the bot buys
  many coins **small — 0.012 SOL each**, just above the 0.01 SOL minimum
  round trip — and never averages down into a dead coin.
- The harness shifts every reserve the bot meets by the bot's own net flow
  into the curve, and sends those shifted reserves as marks for held coins:
  a "stranded" position can almost always be sold back for roughly what was
  put in, once the coin goes quiet and the mark arrives.

So the bot:

- **Enters** a coin only after it spiked to ≥2x its creation price and
  retraced to ≤1.10x, with at least 2 buys seen and ≥0.1 SOL of real
  reserves. Each coin is traded at most once — no scale-ins, no re-entry —
  so every entry is exactly one 0.012 SOL round trip, capped at 1% of the
  coin's real reserves per order as the protocol requires.
- **Rides runners with a trailing stop**: once a position is 20% above entry
  cost, it sells everything when the price gives back 15% from its peak. No
  fixed profit tranches — a runner is held until it turns.
- **Exits fast on reversion**: hard stop 3% under entry cost, and a time
  stop after ~3600 slots (~24 minutes) so dead money frees the position slot
  for the next coin.
- **Sizes every sell to fit the curve's real reserves** (payout capped at
  95% of real SOL), so a sell is never rejected for exceeding them; when the
  payout is not worth the transaction fee it waits for a second wave instead
  of spamming orders.
- A coin is marked done only once its position is **observed** fully gone —
  never when a sell is merely sent — so a rejected sell or a failed
  transaction can never strand a position with its slot blocked.

Every decision is a pure function of the event stream — no clock, no
randomness, no network — so the two grader runs produce byte-identical
action logs. The bot trades many coins small instead of a few coins big, to
clear the 20-coin minimum bar (a round trip of at least 0.01 SOL on each of
at least 20 coins) with max drawdown under 50%.

Local dev grade (kit's 24h window, real engine): **net PnL −0.068 SOL over
111 coins, 224 fills, win rate 5.4%, max drawdown 0.68%** — close to
breakeven (90% interval −0.096 to −0.035 SOL). The remaining loss is the
fee drag on the many small losing round trips, partly offset by the few
runners (3 coins made 81% of the gains). Higher dip peaks lose even less
(2.5x: −0.054; 3x: −0.027) but trade too few coins to clear the 20-coin bar
safely, so 2x is the balance point.

## Layout

- `main.ts` — the bot (entry point the harness runs as `node /bot/main.ts`):
  wire protocol, per-coin bookkeeping, order plumbing.
- `strategy.ts` — the strategy itself as named pure functions (entry signal,
  exit signal, buy/sell sizing).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, copied
  verbatim from the bounty kit's SDK.
- `LICENSE` — MIT.

## Run

Node 22.18+ (the grader runs Node 22.23.4; Node strips the types, no build
step, no dependencies):

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout: it reads `hello` /
`batch` / `done` JSON lines and writes exactly one `reply` per batch.
Diagnostics go to stderr. To grade it on the kit's dev data:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
