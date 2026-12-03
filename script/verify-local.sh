#!/usr/bin/env bash
set -euo pipefail

project=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/zerocap-verify.XXXXXX")
printf 'Verification scratch directory: %s\n' "$scratch" >&2

cp -R "$project/src" "$project/test" "$project/script" "$project/foundry.toml" "$scratch/"
ln -s "$project/lib" "$scratch/lib"
ln -s "$project/node_modules" "$scratch/node_modules"

cd "$scratch"
forge test --offline -vv
node script/local-demo.mjs
