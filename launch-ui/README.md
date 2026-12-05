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
2. Use the telemetry schema below for scan, proposal, approval and rejection events. Supply the optional confirmed transaction hash when known. The first version exposes fixed descriptions and does not forward arbitrary log strings.
3. For the detailed capture drawer, define a typed record for the health factor at detection, baseline and combined quote amounts and their asset, route attribution, and whether inference ran or changed the route. Include the position/opportunity ID before signing and the confirmed transaction hash after settlement. The UI currently marks these as unavailable when they cannot be determined from the receipt or signed plan.
4. Verify one workloop emits its scan, opportunity, model decision and governed approval events with matching identifiers. Confirm that the existing worker cadence and latency are unchanged. Keep raw transactions, signatures, keys, private prompts and provider credentials outside this file.

```json
{"chainId":84532,"market":"Morpho","kind":"no_opportunity","ts":"2026-12-05T20:00:00.000Z"}
```

Supported markets are `Morpho` and `Aave v3`. Supported event kinds are `scan`, `no_opportunity`, `eligible`, `model_proposed`, `model_skipped`, `approved`, and `rejected`. An optional `transaction` is a 32-byte hex transaction hash. The reader scans only the last 128 KiB and reports stale telemetry independently from the chain feed.
