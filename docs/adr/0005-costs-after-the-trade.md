# ADR 0005: fees and slippage are deducted after the trade

- Status: accepted
- Date: 2026-12-27
- Amends: ADR 0002, ADR 0004

## Decision

Entry, exit, stop, target and sizing use signal prices only. Slippage is `price × slippageBps` for each entry and exit order, stored per trade like fees, and deducted from net P&L and equity. Expiry settlement has no slippage.

Group stop, target and trail use P&L before fees and slippage. Portfolio-level (`strategy.risk`) limits still use net P&L because they cover the whole account.

## Consequences

- The same prices produce the same stop on other backtest platforms, whatever costs are configured.
- A stop-out loses the configured limit plus costs.
- Live still counts entry fees toward the combined stop, so it can exit slightly earlier.
- Results differ from runs made before this change.
