# ADR 0001: use a deterministic event-driven simulation core

- Status: accepted
- Date: 2026-12-16

## Context

The target is time-based and rules-based options strategy backtesting. Strategies may need scheduled entries/exits, multi-leg groups, per-leg premium risk, portfolio risk, delayed actions, re-entry, expiry settlement and custom state. A loop that only evaluates indicator values is a poor abstraction for these requirements.

## Decision

Use a deterministic minute-event simulation core with typed triggers, condition expressions and actions. Keep exchange product metadata, historical data retrieval, fees and settlement rules in exchange-specific adapter modules. Strategy JSON compiles directly to the typed rule/action structures.

## Consequences

- New strategies do not require new engine code when existing DSL events/actions suffice.
- Event processing order and no-look-ahead guarantees can be tested.
- Exchange-specific assumptions remain visible and replaceable.
- The one-minute OHLC data resolution still limits intrabar execution fidelity.
