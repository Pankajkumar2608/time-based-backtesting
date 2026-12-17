# Domain model and glossary

| Term | Meaning in this project |
|---|---|
| Underlying | The index or asset price series used to select option strikes and calculate notional / settlement. |
| Option instrument / contract | A listed call or put with strike, expiry, multiplier, tick and settlement metadata. |
| Option chain | The set of listed option contracts for an underlying and expiry; this downloader stores the contracts as a product catalogue plus per-contract candle series. |
| Option leg | One buy/sell instruction within a strategy package. |
| Position lot | An executed quantity for one leg that has an entry timestamp, entry premium, remaining contracts and allocated entry fee. |
| Position group | Related legs opened and monitored together, such as a straddle or strangle. |
| Strategy rule | A trigger plus optional condition plus actions. |
| Trigger | A time, completed-bar or position-closed event that asks the rule to evaluate. |
| Condition | Typed boolean expression over market, position, portfolio, clock, event or strategy-variable values. |
| Action | Open/close position, mutate a strategy variable or schedule nested actions. |
| Fill | Simulated execution with price, time, side, size, fee and reason. |
| Trade | Closed amount with gross P&L and allocated fees. Partial closes create separate trade records. |
| Mark price | Exchange fair-value reference, distinct from last traded price; used by configured mark-trigger risk / margin checks. |
| Premium | Option price per contract unit as quoted by the market. |
| Contract multiplier / value | Product metadata that converts contract quantity into underlying units for P&L/notional. |
| Notional | Underlying/index price multiplied by contract quantity and contract multiplier. |
| Intrabar ambiguity | A one-minute candle touches multiple possible exit conditions, but OHLC does not reveal the order. |
| Initial margin | Estimated funds required to open or maintain a position. |
| Maintenance margin | Estimated minimum equity required to keep the position open. |
| TWAP | Time-weighted average price. Delta India option expiry settlement uses a 30-minute underlying-index TWAP. |
| Look-ahead bias | Using information that would not yet have been known at the simulated decision timestamp. |
| Event-driven | Evaluating explicit events and changing strategy state in chronological order, rather than making every trade from indicators. |
| DSL | Domain-specific language; here, typed JSON configuration that describes strategy rules and actions. |

## Sign conventions

- Long option: rising premium produces positive gross P&L.
- Short option: falling premium produces positive gross P&L.
- Positive funding is not applied in this options-only engine unless a future product-specific carry/funding module is implemented.
- Fees and liquidation penalties are expenses and reduce equity.
