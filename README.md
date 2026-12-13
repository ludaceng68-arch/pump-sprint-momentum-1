# Pump.fun Paper Sprint — momentum bot (entry 1)

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ludaceng68-arch/pump-sprint-momentum-1/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ludaceng68-arch/pump-sprint-momentum-1/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Paper-trading bot for make.fun's **Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid** ($2 USDC, 10 places, free entry): forward replay of real chain data recorded after entries close, places by net PnL over the six-hour final, reward needs net PnL > 0 after every fee. Nothing trades for real.

## Run

`node main.ts` — Node 22, no dependencies, one file. Protocol `agent-fun/replay/v2`: NDJSON on stdin (`hello` once with capital/caps/latency/fees, one `batch` per slot `{seq, slot, events, marks, fills, account}`, then `done`); exactly one `reply` per batch echoing `seq`, orders buy `quote_lamports` / sell `token_amount`, each with `client_id` + `max_slippage_bps`. Orders fill `latency_slots` later vs post-trade curve reserves; buys capped at `caps.max_order_bps_of_real_reserve` of real SOL reserve; curve + tx fees apply, some orders fail. Capital/caps read from `hello`, never hardcoded. Deterministic: no clock, randomness or network.

## Strategy (conservative variant — protecting net > 0 beats chasing first)

Memecoin momentum + hard risk control: most coins die, so trade rarely, small, only into proven strength. **Entry** (all must hold): real reserve 8–60 SOL; +35% over ~150 s but <3x create price; ≥8 buys, ≥65% buy share, ≥2 SOL volume; age 1–45 min; gain sustained over last 3 batches; no >+60% vertical in ~30 s. Strongest first, one buy/batch, one entry per mint ever. **Size**: 4% of capital, ≤4% of reserve, ≤80% of harness cap, ≤3 positions. **Exits**: half at +70% once, rest 30% trail; full on −22% stop, 25% trail after +40%, +160% TP, momentum fade after ~5 min, 30 min time stop if <+10%, hard 60 min. **Brake**: no buys at −6% equity, sell all at −8%.

## Self-test

`node sim.mjs main.ts` — mock harness, 400 batches (runner/rug/noise/thin mints), fills next batch at last price, 1.25% curve fee + tx fee: 400/400 replies, no cap/overspend breach, thin mint never bought, runner bought, sold in two tranches, net PnL +0.455 SOL on 10 SOL (synthetic, illustrative only). A 600-batch × 60-event stress feed (2,000 mints, malformed line included) also passes in ~1.3 s.
