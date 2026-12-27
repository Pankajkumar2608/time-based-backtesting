# Engine specification

## Purpose

Provide a deterministic simulator for option strategies that are primarily driven by clock events, option/underlying price events, position state, portfolio state and strategy state. Indicators are not a required concept in the strategy model.

## Non-goals in this version

- Exact exchange matching-engine or order-book queue simulation.
- Tick-by-tick replay or guaranteed intraminute execution ordering.
- A complete replica of Delta's portfolio margin, liquidation or ADL system.
- An options pricing model that synthesizes missing option premium candles.
- Automatic inference of missing historical FX conversion rates.

## Domain boundaries

- **Instrument**: listed option contract metadata, including right, strike, expiry, contract multiplier, tick size, quote/settlement currency and exchange risk/fee metadata.
- **Leg definition**: one strategy instruction to trade a selected instrument with side, quantity and per-leg risk controls.
- **Position lot**: an opened leg in the simulation, with entry price/time, remaining contracts, accumulated fee allocation and mark state.
- **Position group**: related option legs opened by one action and managed by group-level P&L controls.
- **Rule**: a trigger, optional predicate and action list.
- **Event**: a clock tick, completed candle, position close, expiry, or scheduled delayed action.
- **Fill**: simulated execution record, including side, price, fees, liquidity assumption, timestamp and reason.
- **Trade**: closed quantity with allocated entry/exit fees and realized net P&L.

## Deterministic simulation contract

Given identical strategy JSON, market data, engine version and runtime time-zone database, the simulator must produce the same fills, trades, warnings and equity points in the same order.

All timestamps are UTC epoch milliseconds. Rule schedules specify an IANA timezone. A candle timestamp represents candle **open**. A completed-bar trigger evaluates the candle whose interval just closed and queues actions no earlier than the next available minute open. No rule may read the high/low/close of a candle before its close phase.

## Per-minute processing order

1. Load the futures candle for the current timestamp. Strikes, conditions, fees and margin use futures; expiry settlement uses the index.
2. Settle positions whose contract expiry timestamp has been reached, using exchange settlement price or explicit TWAP reconstruction.
3. Execute previously queued actions due at this timestamp.
4. Evaluate local-time rules.
5. Evaluate per-leg intrabar stop / target / trail against configured traded or mark OHLC.
6. Refresh position marks and unrealized P&L.
7. Apply group and portfolio risk controls inside this candle (ADR 0004), then the estimated maintenance-margin check on what is still open (liquidation closes at the next minute open).
8. Record account equity / margin state.
9. Evaluate bar-close rules using the just-completed candle; queue their actions for the next minute.

This order is part of the engine contract. Changing it requires an ADR and regression tests.

## Multi-leg atomicity

An `open_position` action first resolves every leg using the same timestamp's underlying price and available option contracts. It must have a current traded candle for every requested leg. If any leg cannot be resolved or is missing a candle, no leg is opened. Margin utilization is calculated on the proposed whole package; if it breaches the strategy limit, the complete package is rejected.

## Contract selection

Expiry selection is deterministic and uses only contracts listed and present in loaded data at the decision timestamp. Supported selectors: nearest, second-nearest, exact local expiry date, and minimum days to expiry. A multi-leg package uses one common expiry: the nearest (or otherwise selected) expiry that can satisfy every leg. The engine does not open a diagonal by pairing a call from one expiry with a put from another. Strike selection: ATM, OTM/ITM step, signed offset from nearest listed strike, fixed strike, or closest premium. The current premium selector chooses the closest available candle open; it does not interpolate a synthetic quote.

## Strategy condition operands and position adjustments

- `underlying_change_pct` calculates close-to-close percentage change using only completed one-minute underlying candles. A scheduled entry at the current minute's open cannot read that candle's future close.
- `option_metric.atm_straddle_premium` finds the nearest expiry with a common call/put strike, chooses the strike nearest the underlying reference, and sums the selected source's option premium. At a scheduled minute-open phase it reads current candle opens; in completed-bar phase it reads the latest completed closes. If either side is unavailable, the operand is undefined and a numeric comparison fails closed (no entry).
- `move_group_stop_to_cost` modifies remaining open legs in a position group by setting each leg's stop premium to its own entry premium. This is an explicit position-management action and is intended to be fired by a `position_closed` rule after an SL event.
- Time triggers with `frequency: "weekdays"` accept a custom set of ISO weekday numbers (Monday=1 through Sunday=7), so they can represent any selected subset of the week.

## Risk controls

- Per-leg stop / target are measured from entry option premium. For a short leg, premium rise is adverse (stop) and premium fall is favourable (target).
- Per-leg trailing stop is computed from the best favourable premium observed before the current candle. This deliberately avoids assuming an intrabar high/low order that OHLC does not establish.
- Group-level max loss/profit/trailing are computed from the group P&L before fees and slippage, including realized portions and remaining open legs.
- Portfolio-level max loss/profit/trailing operate across strategy P&L.
- Group and portfolio exits fill in the same candle, where combined P&L crosses the limit (or at the open on a gap). See ADR 0004 and 0005.

## Fill model

Market entries use the current candle open. Stop and target exits triggered by traded OHLC use the touched trigger price, with opening-gap handling. Slippage is recorded separately as a cost and never changes a price (ADR 0005). If the risk source is mark price, mark OHLC determines whether a trigger occurred, while the fill uses the adverse traded-candle extreme as a deliberately conservative proxy (and emits a warning), because mark price is not executable. Prices are rounded to the contract tick size. The simulator currently fills the requested quantity completely; there is no depth/queue/partial-fill market model. This is an explicit assumption.

If stop and target are both touched in a minute candle, `stop_first` is the conservative default. The result includes `AMBIGUOUS_INTRABAR_STOP_TARGET`. `target_first` is available only as a sensitivity assumption, not a claim of true execution order.

## P&L and fees

Linear option contract gross P&L in quote currency is `(exit premium - entry premium) × contracts × contract multiplier × direction`, where long direction is +1 and short direction is -1. It is converted to strategy currency using the configured fixed quote-to-account FX scalar. Inverse / quanto contracts need an exchange-specific P&L adapter before use; do not assume this linear formula applies to a different settlement structure.

Delta India option fee base is the minimum of notional fee and premium cap, then GST is added. Product commission rates, fee cap, GST and account currency are configurable where strategy/product metadata allows. Entry and exit fees are both included. A strategy may supply a timestamp-effective `feeSchedule`; the latest entry whose `effectiveFrom` is not after the fill timestamp applies. The engine does not automatically discover historical fee schedules.

## Expiry settlement

When option expiry is reached, an explicit product settlement price takes precedence. Otherwise, for Delta India style settlement, the simulator attempts to derive the underlying settlement reference from the 30 prior one-minute underlying-index closes. Call intrinsic is `max(TWAP - strike, 0)`; put intrinsic is `max(strike - TWAP, 0)`. Approximate reconstruction emits `APPROXIMATE_EXPIRY_TWAP`. Up to 5 of the 30 minutes may be missing, in which case the available closes are averaged. With more missing, the position is not assigned a fabricated settlement fill.

## Margin

Product metadata margin rates take precedence. If absent, the default short-option model uses the published Delta India base rates. Margin used is an estimate. It currently does not model margin scaling factors / size tiers, portfolio offsets or exact exchange liquidation state. A margin breach queues a conservative next-minute close and emits `ESTIMATED_LIQUIDATION`.

## Data validation

The market-data book rejects duplicate symbol/time candles, non-finite prices, invalid OHLC ordering, negative option premiums, non-positive underlying prices and invalid volumes. Option traded and mark candles may be zero because a contract can expire worthless. The downloader records data gaps but does not synthesize data. By default it downloads every expiry in the requested window together with the near-spot call and put chain (ATM ± N listed strikes around that expiry's observed underlying range), including mark candles. A symbol cap is an optional smoke-test budget, not the normal path. Entry packages require a current option candle for all legs. Mark-trigger rules require actual mark candles and do not silently fall back to traded candles. If a current mark candle is missing during MTM / margin processing, the engine flags it and uses the current traded close instead of carrying a stale mark forward.

## Extension rules

- New exchange logic belongs in an exchange adapter, not in the generic strategy evaluator.
- New strategy features should be represented in typed domain objects, not `eval()` strings.
- UI templates are authoring conveniences only. Every generated leg, filter and adjustment must map to a typed engine action/condition and be covered by simulator tests; the frontend must not approximate trade results itself.
- Add public-interface tests before extending event ordering, fill semantics, margin or expiry handling.
- Any change affecting determinism, look-ahead assumptions, fee/P&L or event order requires regression tests and a decision record.


## Absolute premium risk controls

An option leg may define `stopLossPremium` and/or `takeProfitPremium` as absolute option premium trigger values. They use the same selected trigger stream (`traded` or `mark`) as percentage controls and are evaluated against the option candle high/low. For long options, the stop is crossed below and target above the premium; for short options, the stop is crossed above and target below. When both percent and absolute values are supplied for the same control, the absolute premium field takes precedence in the current engine.
