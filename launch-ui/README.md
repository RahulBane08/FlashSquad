# FlashSquad live desk

## Run locally

```sh
npm ci --ignore-scripts
npm test
npm run build
npm start
```

Open `http://127.0.0.1:4319/` for the Base Sepolia desk. Open `/?view=replay` for the original illustrative snapshot. The modes are separate so an empty or unavailable live feed cannot display sample payouts as real results.

The Node service serves the site and cached JSON on the same origin. One background refresh checks the safe Base Sepolia head about every 15 seconds and reads wallet balances no more than once per 90 seconds unless a new payout asset appears. Requests serve the last serialized snapshot and support conditional GETs. The service uses a second public RPC on failure and backs off to at most one refresh per minute while both are unavailable. The browser requests one snapshot every 15 seconds while the tab is visible. Opening a live capture uses the loaded snapshot.

The index persists its safe block and block hash, and checks the hash before advancing. It scans at most four 1,500-block ranges per refresh. A missing or old index can take several cycles to catch up. The ledger groups payouts by token contract and keeps the executor's cost reserve separate from earnings. The desk displays the Morpho fixture assets as `mUSDC` and `mcbBTC`, distinct from Aave's USDC and WETH. Network fees include execution, L1 data, and operator fees when all three are available.

## Runtime settings

| Setting | Default |
| --- | --- |
| `FLASHSQUAD_UI_HOST` | `127.0.0.1` |
| `FLASHSQUAD_UI_PORT` | `4319` |
| `FLASHSQUAD_UI_RPC` | Public Base Sepolia RPC |
| `FLASHSQUAD_UI_FIRST_BLOCK` | `67896495`, first verified capture within this deployment |
| `FLASHSQUAD_UI_INDEX` | `state/base-sepolia-v2.json` |
| `FLASHSQUAD_UI_TELEMETRY` | Unset |

For hosting, run one long-lived Node instance with a persistent index volume. Use an HTTPS reverse proxy if publishing. Keep the API and UI on the same origin. The HTTP service has no signing or transaction submission endpoints.

## Handoff when Claude is available

1. Export a separate append-only NDJSON feed from the Aave and Morpho workers, off their quote and submission paths. Append a heartbeat after each completed scan, including scans with no eligible borrowers. Confirm the path and rotation strategy.
2. Use the telemetry schema below for scan, proposal, approval and rejection events. Reuse the same `opportunity` across events for a single candidate. Supply the optional confirmed transaction hash when known.
3. Emit a `capture` record with the estimates and inference details for the drawer. Include the opportunity ID before signing and the confirmed transaction hash after settlement.
4. Verify one workloop emits its scan, opportunity, model decision and governed approval events with matching identifiers. Confirm that the existing worker cadence and latency are unchanged. Keep raw transactions, signatures, keys, private prompts and provider credentials outside this file.

```json
{"chainId":84532,"market":"Morpho","kind":"no_opportunity","ts":"2026-12-05T20:00:00.000Z"}
```

Supported markets are `Morpho` and `Aave v3`. Activity kinds are `scan`, `no_opportunity`, `eligible`, `model_proposed`, `model_skipped`, `approved`, and `rejected`. The optional `opportunity` is 32 lowercase hex characters. When present, the newest event is kept for each opportunity and kind. The optional `transaction` is a 32-byte hex hash prefixed by `0x`.

```json
{"chainId":84532,"market":"Morpho","kind":"capture","ts":"2026-12-05T20:00:01.000Z","opportunity":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","transaction":"0xabababababababababababababababababababababababababababababababab","capture":{"healthFactorBps":"10020","token":{"symbol":"USDC","decimals":6},"baselineQuote":"170100000","combinedQuote":"273600000","route":{"mode":"LIQUIDATION_PLUS_ARB","routeId":"sale-first"},"inference":{"ran":true,"changedRoute":true,"source":"sniper"},"winner":"sniper"}}
```

| Capture field | Format |
| --- | --- |
| `healthFactorBps` | String of 1–12 digits. `10000` means a health factor of 1.0. |
| `token` | `symbol` has 1–16 ASCII letters, digits, periods, hyphens, underscores, or spaces. `decimals` is an integer from 0 to 36. |
| `baselineQuote`, `combinedQuote` | Signed integer strings in token base units, with up to 40 digits and an optional minus sign. `combinedQuote` can also be null. |
| `route` | `mode` is `LIQUIDATION_PLUS_ARB` or `LIQUIDATION_ALONE`. `routeId` is `direct`, `sale-first`, or `alternative-first`. |
| `inference` | `ran` and `changedRoute` are booleans. `source` is `sniper`, `scout`, or `rules`. |
| `winner` | `baseline`, `scout`, or `sniper`. |

Only `capture` events carry the required `capture` object. Capture events enrich the drawer through the transaction hash and are omitted from activity. The newest settled capture per opportunity is used for the lookup. The reader scans the last 128 KiB, rejects lines over 4096 bytes and records with unknown fields, and marks the worker feed stale independently of the chain feed when its newest valid event is more than five minutes old.
