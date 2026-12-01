# pumpfun-paper-sprint

[![make.fun bounty](https://make.fun/badge/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![make.fun rank](https://make.fun/badge/rank/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![make.fun reward](https://make.fun/badge/reward/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A zero-dependency TypeScript paper-trading bot for pump.fun bonding curves,
built for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on make.fun. It speaks the `agent-fun/replay/v2` protocol (the `hello` /
`batch` / `orders` / `slot` wire) through the vendored house SDK and trades a
fresh 6-hour window of real pump.fun chain data with 10 SOL of paper capital.

## Strategy

Early-momentum breakout on fresh launches, with fast exits:

- **Enter** a new coin only while it is young (4–12 trades), already up
  ≥15% from its first print, mostly bought (≥60% buys), and still making
  higher prints than three trades ago. One entry per mint, ever.
- **Size** up to 0.25 SOL per position, built up over a few batches because
  each batch's buys are capped at 1% of the mint's real SOL reserve.
  At most 5 open positions.
- **Exit** the whole position on take-profit (+30%), stop-loss (−12%), a
  trailing give-back (15% off a peak of +15% or better), or staleness
  (held ~20 minutes of slots without a real gain).

Every decision is a pure function of the batch stream and the bot's own
state — no clock, no environment, no randomness — so two runs produce
identical action logs.

## Run it

```sh
node main.ts
```

Node 22+, no install, no build step, no network access at runtime. The
harness drives it over stdin/stdout; diagnostics go to stderr.

## Layout

- `main.ts` — entrypoint; hands the strategy to the SDK's `runBot`.
- `strategy.ts` — the strategy (the original work in this repo).
- `vendor/makefun-bot.ts` — the house SDK, vendored byte for byte.
