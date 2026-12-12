# Pump.fun Paper Sprint — momentum bot (entry 1)

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ludaceng68-arch/pump-sprint-momentum-1/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ludaceng68-arch/pump-sprint-momentum-1/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for make.fun's **Pump.fun Paper Sprint: Free Entry,
Six Hours, Top 10 Paid** bounty ($2 USDC, 10 places, entry free). It
trades pump.fun tokens on a forward replay of real chain data recorded
after entries close; places go by net PnL over the six-hour final and a
reward needs net PnL above 0 after every fee. Nothing trades for real.

## Run it

```sh
node main.ts
```

Node 22, no dependencies, one file. Protocol `agent-fun/replay/v2`
(harness `pumpfun-replay/v2`): newline-delimited JSON on stdin —
`hello` once (capital, caps, latency_slots, fees), then one `batch`
per slot with universe events (`{seq, slot, events, marks, fills,
account}`), then `done`. The bot writes exactly one `reply` per batch
on stdout, echoing `seq`, carrying `orders` (buy: `quote_lamports`
spent incl. curve fees; sell: `token_amount`; each with `client_id`
and `max_slippage_bps`). Orders fill `latency_slots` after the
decision slot against post-trade bonding-curve reserves; buys on one
mint per reply are capped at `caps.max_order_bps_of_real_reserve` of
its real SOL reserve; curve fees are the landing trade's protocol +
creator bps (fallbacks in `hello.fees`), plus base + priority tx fees,
and a seeded share of orders fail. Capital and caps are read from
`hello`, never hardcoded. Deterministic: no clock, no randomness, no
network.

## Strategy

Memecoin momentum with hard risk control — most pump.fun coins die, so
the bot trades rarely, small, and only into strength other buyers have
already proven. This entry is the conservative variant (top 10 paid,
bar is net PnL > 0, so protecting the bar beats chasing first place):

- **Entry** (all must hold): real SOL reserve 8–60 SOL (exit liquidity,
  away from curve completion); price +35% over ~150 s but under 3x its
  create price; ≥8 buys, ≥65% buy share, ≥2 SOL volume in the window;
  mint age 1–45 min; gain sustained over the last few batches (not one
  spike); no >+60% vertical in the last ~30 s (latency fills land
  above a blow-off top). Strongest momentum first, one new buy per
  batch, one entry per mint ever.
- **Sizing**: 4% of starting capital, ≤4% of the mint's real reserve,
  ≤80% of the harness order cap; at most 3 open positions.
- **Exits**: sell half at +70% once, remainder rides a 30% trailing
  stop; full exit on −22% stop, 25% trailing stop once up +40%, +160%
  take profit, momentum fade (15% below the ~150 s-ago price after
  ~5 min), 30 min time stop if not up +10%, hard exit at 60 min.
- **Portfolio brake**: no new buys at −6% equity vs start; sell
  everything at −8%.

## Self-test (synthetic replay, mock harness)

A local mock harness fed 400 batches (runner / rug / noise / thin-liquidity
mints), filling orders next batch at last price with 1.25% curve fee +
tx fee: 400/400 replies with correct seq, no order-cap or overspend
breach, thin mint never bought, runner bought and sold in two tranches,
net PnL +0.455 SOL on 10 SOL paper capital in that synthetic window
(illustrative only — the graded window is recorded after entries close).
A 600-batch × 60-event stress feed (2,000 mints, malformed line included)
also passes: 600/600 replies in ~1.3 s.
