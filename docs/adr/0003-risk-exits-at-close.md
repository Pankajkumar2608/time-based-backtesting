# ADR 0003: group and portfolio risk exits fill at the triggering close

- Status: superseded by ADR 0004
- Date: 2026-12-26

## Decision

Combined stop-loss, target and trailing exits (group and portfolio) are checked on each 1-minute close and fill at that same candle's traded close plus slippage. They previously filled at the next minute's open. Scheduled entries and exits still fill at the candle open; estimated liquidations still fill at the next open.

## Consequences

- The fill assumes no delay between the check and the order, so it can be slightly optimistic.
- Losses can still exceed the configured stop, because the price can move past it within the candle.
- Results differ from runs made before this change.
