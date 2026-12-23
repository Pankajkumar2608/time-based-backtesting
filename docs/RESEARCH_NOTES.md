# Research notes — Delta Exchange India options

Research snapshot date: 16 December 2026. Confirm the exchange docs again before a production release because fees, API fields and contract rules can change.

## Primary documentation

- Delta India API v2 docs: https://docs.delta.exchange/
- Delta India REST API base: https://api.india.delta.exchange
- Delta India public product catalogue: `GET /v2/products`
- Delta historical OHLC: `GET /v2/history/candles`
- Delta official fee guide: https://www.delta.exchange/support/solutions/articles/80001176382-how-are-trading-fees-calculated-at-delta-exchange-india-
- Delta option expiry settlement help: https://www.delta.exchange/support/solutions/articles/80001176515-how-are-options-settled-at-delta-exchange-india-
- Delta option contract specs: https://www.delta.exchange/app/contract-specs

## Facts used by the implementation

1. The public India API uses `https://api.india.delta.exchange`.
2. `/v2/products` returns product metadata, including contract value, tick size, contract type, state, settlement information and risk/commission fields. The adapter paginates using the response cursor.
3. `/v2/history/candles` accepts 1-minute (`1m`) resolution and symbol-specific historical time ranges. API documentation specifies a maximum of 2,000 candles in a response, so the adapter chunks requests below that limit.
4. Delta's documented symbol scheme for options includes a right (C/P), underlying, strike and date code. The parser maps the `DDMMYY` expiry date to 17:30 Asia/Kolkata as the contract expiry timestamp.
5. Delta India options are European-style. The help article describes expiry at 5:30 PM IST and settlement based on a 30-minute underlying index TWAP. Call settlement is intrinsic value above strike; put settlement is intrinsic value below strike.
6. Delta India options fee help describes a 0.010% notional fee capped at 3.5% of option premium, plus 18% GST on fees. It also describes no trading fee when a short option expires worthless. The model calculates fee as `min(notional × 0.0001, premium value × 0.035) × 1.18` by default.
7. Delta India option margin guidance states a base short-option initial margin of index × 0.5% + option mark premium, and maintenance margin of index × 0.25% + option mark premium. Product metadata takes precedence when supplied.
8. Product metadata includes margin scaling fields. This implementation currently imports base initial/maintenance rates, but does not implement all size-dependent scaling or portfolio offset logic. This is explicitly called out as a limitation.
9. The current API documentation identifies the BTC index series `.DEXBTUSD`; the downloader takes strikes and conditions from the perpetual futures (`BTCUSD`, `ETHUSD`) and uses the index only for settlement. Default index symbols use `.DEXBTUSD`, `.DEETHUSD`, `.DESOLUSD`. Confirm available underlyings and symbol names against live product/index catalogue output before expanding the list.

## Fee model boundary

These are India-specific options assumptions. They must not be confused with Delta Global fee schedules, which may have different rates and caps. For historical backtests, a current fee article does not prove the exact schedule in every past month. Strategy-level fee overrides are supported, but dated historical schedules are not automatically sourced in this version.

## Data and environment note

The local execution environment used to package this project could not resolve external hosts (GitHub / Delta API) during the build. Therefore no claim is made that live 90-day Delta candles were downloaded or backtested in this workspace. The downloader is included and mocked adapter tests cover cursor pagination, request chunking and normalization. Run it from a network-enabled machine and inspect the resulting data-quality notes before interpreting a strategy.

## Engineering reference

Matt Pocock skills repository: https://github.com/mattpocock/skills

The project follows the repository's publicly described emphasis on primary-source research, explicit domain modeling / glossary / ADRs, test-driven vertical slices and reviewable module boundaries. A network clone could not be completed in the sandbox due DNS failure.
