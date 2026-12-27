# ADR 0004: combined risk exits are checked inside the candle

- Status: accepted
- Date: 2026-12-27
- Supersedes: ADR 0003

## Context

Live checks group and portfolio stops on every tick. Checking only the 1-minute close missed stops when a move reversed within the minute, and overshot the stop when it continued.

## Decision

Price all legs together at the open, an "up" point (calls at high, puts at low), a "down" point (calls at low, puts at high) and the close. If combined P&L crosses a limit, fill every leg the same fraction of the way from the open to that point. A gap past the limit fills at the open.

- P&L uses mark candles, or traded candles when there is no mark. Fills use traded candles plus slippage.
- When one candle holds both stop and target, `stopAndTargetConflict` decides and the trade is marked ambiguous.
- The trail uses the peak from before the candle's high/low. The close is also tested against the new peak, because it is known to come last.
- If a leg was already closed inside the candle, only the close is used, since the high/low may have come first.

## Consequences

- Fills at the limit are optimistic: live pays spread, delay and overshoot. `slippageBps` must cover them.
- A volatility spike that lifts calls and puts together and reverses within the minute can be missed.
- If a leg stop and a tighter combined stop fall in the same candle, the leg stop is applied first.
- Exact results need tick data. Results differ from runs made before this change.
