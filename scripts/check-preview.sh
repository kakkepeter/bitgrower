#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
base=${1:-https://bitgrower.kakkepeter1.workers.dev}
base=${base%/}
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

check() {
  local route=$1 file=$2 status
  status=$(curl --silent --show-error --max-time 20 --compressed \
    --dump-header "$scratch/headers" --output "$scratch/body" \
    --write-out '%{http_code}' "$base$route")
  if [[ $status != 200 ]]; then
    printf 'FAIL %s returned HTTP %s\n' "$route" "$status" >&2
    return 1
  fi
  if ! cmp -s -- "$scratch/body" "$root/public/$file"; then
    printf 'FAIL %s differs from public/%s\n' "$route" "$file" >&2
    return 1
  fi
  if ! grep -Eiq '^x-robots-tag:[[:space:]]*noindex, *nofollow[[:space:]]*$' "$scratch/headers"; then
    printf 'FAIL %s is missing the preview X-Robots-Tag\n' "$route" >&2
    return 1
  fi
  printf 'OK %s matches public/%s and sends noindex, nofollow\n' "$route" "$file"
}

check / index.html
check /guides/mining-profitability guides/mining-profitability.html
check /guides/solar-mining guides/solar-mining.html
check /guides/guides.css guides/guides.css
