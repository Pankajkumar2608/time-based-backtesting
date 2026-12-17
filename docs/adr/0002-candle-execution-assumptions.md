# ADR 0002: conservative one-minute candle execution

- Status: accepted
- Date: 2026-12-16

## Context

The available history is one-minute OHLC, not a full tick / order-book stream. OHLC values do not establish whether a candle's high occurred before its low.

## Decision

Use candle open for scheduled market entries, configurable adverse slippage, trigger price for stop/target exits, and a configurable stop-first/target-first conflict policy. The default is stop-first. Emit a warning whenever both stop and target are inside one bar. Do not synthesize missing option prices.

## Consequences

- Backtests remain reproducible and can be run on available 1-minute data.
- Results are not tick-accurate. Users must not interpret the selected intrabar policy as the true fill sequence.
- A future tick/trade replay mode can replace this adapter while preserving the strategy DSL and portfolio model.
