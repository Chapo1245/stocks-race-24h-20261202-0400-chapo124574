# Burst Rider — stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Chapo1245/stocks-race-24h-20261202-0400-chapo124574/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Chapo1245/stocks-race-24h-20261202-0400-chapo124574/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A long-only trading bot for the [make.fun bounty](https://make.fun/bounty/stocks-race-24h-20261202-0400): race a tokenized-stock trading bot live for 24 hours (NVDAX, QQQX, SPYX, TSLAX vs USDC, $1,000 paper money, 1-minute on-chain bars, protocol `agent-fun/bars-replay/v1`).

## Idea

One-minute moves in these pools are mostly noise (median |1m return| 0–2 bps) while a full round trip costs ~42 bps, so scalping is hopeless. What pays is riding multi-hour bursts: when a stock's 30-minute return jumps over +30 bps while its 4-hour drift is non-negative, buy 40% of equity and hold it with a wide trailing stop. Cut fast when the 60-minute drift turns down, cap the loss on any single trade, and refuse new entries after two losers in a row or inside an hour-block that is already deeply red. The bot stays out of flat/choppy stretches entirely and never opens a position in the last two hours.

## Local dev result (kit dev window, 1,440 bars)

- Net PnL: **+$8.43** (ship gate: ≥ +$3)
- Trades: **22** (guardrail: ≥ 20)
- Max drawdown: **1.33%** (ship gate: < 2%)
- Beats kit baselines on the dev window: ema-cross −$64.77, rsi-bollinger −$31.87, momentum −$36.40

## Run

```sh
node main.ts   # Node 22, stdlib only; speaks NDJSON on stdin/stdout
```

Grade locally from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
