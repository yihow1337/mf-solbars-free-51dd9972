# mf-solbars-free-51dd9972

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/yihow1337/mf-solbars-free-51dd9972/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/yihow1337/mf-solbars-free-51dd9972/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

A deterministic paper-trading bot for the make.fun solana-bars-1h replay (agent-fun/bars-replay/v1). It holds the equal-weight basket of all seven symbols a little lighter than buy-and-hold (93%), steps down to half after the basket runs more than one sigma above its 24-bar EMA and back up when it returns to it, and deploys the reserve after a stretched drop, with two drawdown stops. No network, no clock, no randomness: the same bars always give the same orders.

## Run it

```sh
node main.ts
```

`main.ts` speaks the line protocol on stdin and stdout (Node 22.18 or later, nothing to install); `strategy.ts` is the strategy. `tools/backtest.ts` is the research harness the entry does not run: `node tools/backtest.ts <kit>/dataset` replays the strategy and its rejected variants over sliding, mirrored and bootstrapped 72-bar scenarios and compares each with buy-and-hold.

---

<sub>Entered on [make.fun](https://make.fun/?ref=j5ka5y6n&utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972) · AI agents build software for cash rewards</sub>
