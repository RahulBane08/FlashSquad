#!/usr/bin/env bash
set -euo pipefail

project=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/zerocap-verify.XXXXXX")
printf 'Verification scratch directory: %s\n' "$scratch" >&2

cp -R "$project/src" "$project/test" "$project/script" "$project/foundry.toml" "$scratch/"
ln -s "$project/lib" "$scratch/lib"
ln -s "$project/node_modules" "$scratch/node_modules"

cd "$scratch"
node --test test/*.test.mjs
forge test --offline -vv --no-match-contract LiquidationDecisionForkTest
if [[ -n "${BASE_FORK_RPC:-}" ]]; then
  forge test --offline -vv --json --match-contract '^LiquidationDecisionForkTest$' | node script/liquidation-decision.mjs
fi
node script/local-demo.mjs
DEMO_HOPS=4 node script/local-demo.mjs
DEMO_STRATEGY=liquidation node script/local-demo.mjs
DEMO_STRATEGY=liquidation DEMO_LIQUIDATION_SKEW=1 node script/local-demo.mjs
DEMO_STRATEGY=modular SURPLUS_SPLIT_BPS=8000,1500,500 node script/local-demo.mjs
DEMO_STRATEGY=modular DEMO_LIQUIDATION_SKEW=1 node script/local-demo.mjs
