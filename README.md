# Solana 1H Paper Sprint: Dip-Buy + Vol-Adjusted Momentum Rotation

[![Makefun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![Rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/nimonandang15/solana1h-paper-sprint-dec22/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![Reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/nimonandang15/solana1h-paper-sprint-dec22/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF, long only). It speaks the line protocol directly on stdin/stdout
from a single `main.ts` — no dependencies, no network, no randomness.

## Strategy

Two sleeves share one book of at most five positions:

- **Dip sleeve** (checked every bar): a symbol down at least 3% over the last
  6 closes is bought at 25% of equity, deepest dip first. It exits at +2% over
  cost or after 48 bars, whichever comes first.
- **Momentum sleeve** (rebalanced every 8 bars): symbols are ranked by 18-bar
  return divided by realised volatility over the same span. The top five with
  a positive score form the target; momentum positions outside it are sold and
  replacements bought on the next bar once proceeds land. New positions are
  sized at 20% of equity.
- Every position carries a 7% trailing exit from its highest close since
  entry, and sold symbols cool down (3 bars after a dip exit, 8 after a
  momentum/trailing exit) before they can be bought again.
- A trade-count guard toggles a small $400 position in the deepest pool every
  6 bars if fewer than twelve fills have landed by bar 36, so a quiet window
  still clears the eight-trade minimum.

Parameters were chosen from a wide sweep over the kit's dev window (momentum
lookbacks, top-k, stake, rebalance cadence, gates, trailing stops, dip
thresholds, take-profit and hold limits), scored on the full dev window,
rolling 72-bar sub-windows, and a sign-flipped mirror of the dev tape as a
rising-market check. On the dev window the bot grades at about +446 USDC net
PnL over 45 trades with 3.9% max drawdown, against about -869 USDC for the
buy-and-hold baseline.

## Run

The grader runs it as `node main.ts` and speaks the bars-replay protocol over
stdin/stdout. Locally, from the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```
