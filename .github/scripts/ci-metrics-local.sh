#!/usr/bin/env bash
# Time the local equivalents of CI steps on this machine.
#
#   .github/scripts/ci-metrics-local.sh [--repeat N] [--render]
#
# Default steps: workflow lint, an up-to-date install, check, test, and API
# reference compiles with and without a previous store. --render also builds
# the API reference renderer (`astro build --root api-renderer`, the remote
# render step) twice and verifies its links. The renderer keeps whatever
# incremental cache apps/web/.astro-cache/api-renderer already holds, so the
# first build is cold only when that cache is absent; the report says which.
#
# Nothing is deleted outside temporary directories, and nothing is deployed
# or published. The website build cannot run locally: its Cloudflare adapter
# only exists inside `alchemy deploy`.
set -euo pipefail

repeat=3
render=false
while (($# > 0)); do
  case "$1" in
    --repeat) repeat=$2; shift 2 ;;
    --render) render=true; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

cd "$(git rev-parse --show-toplevel)"
results=$(mktemp)
compile_store=$(mktemp -d)
trap 'rm -rf "$results" "$compile_store"' EXIT

now() { node -e 'process.stdout.write(String(performance.timeOrigin + performance.now()))'; }

# measure <label> <times> <command...>
measure() {
  local label=$1 times=$2
  shift 2
  local samples=()
  for ((i = 0; i < times; i++)); do
    local start end
    start=$(now)
    if ! "$@" >/dev/null 2>&1; then
      echo "$label: command failed: $*" >&2
      echo -e "$label\tfailed\t-\t-\t-\t-" >>"$results"
      return
    fi
    end=$(now)
    samples+=("$(node -e "console.log(((${end} - ${start}) / 1000).toFixed(1))")")
  done
  local sorted median min max
  sorted=$(printf '%s\n' "${samples[@]}" | sort -n)
  median=$(sed -n "$(((times + 1) / 2))p" <<<"$sorted")
  min=$(head -n 1 <<<"$sorted")
  max=$(tail -n 1 <<<"$sorted")
  echo -e "$label\t${samples[0]}\t$median\t$min\t$max\t$times" >>"$results"
  echo "$label: median ${median}s (${samples[*]})" >&2
}

measure "vp run lint:workflows" "$repeat" bash .github/scripts/lint-workflows.sh
measure "pnpm install --frozen-lockfile --offline (up to date)" "$repeat" pnpm install --frozen-lockfile --offline
measure "vp run check --no-cache" "$repeat" vp run check --no-cache
measure "vp test" "$repeat" vp test

if [[ -d apps/web/.data/api-reference ]]; then
  # Like compile-api-reference on a prefix cache hit: the cold run's output is
  # the previous store every warm run reuses.
  compile() {
    rm -rf "$compile_store/out"
    vp exec api-reference compile --data apps/web/.data/api-reference --output "$compile_store/out" --previous "$compile_store/cold"
  }
  measure "api-reference compile (no previous store)" 1 vp exec api-reference compile --data apps/web/.data/api-reference --output "$compile_store/cold"
  measure "api-reference compile (previous store, same data)" "$repeat" compile

  if [[ "$render" == true ]]; then
    dataset=$(compile 2>/dev/null | tail -n 1 | node -e 'process.stdin.on("data", (d) => process.stdout.write(JSON.parse(d).dataset))')
    export API_REFERENCE_STORE="$compile_store/out" API_REFERENCE_CURRENT_DATASET="$dataset"
    if [[ -d apps/web/.astro-cache/api-renderer ]]; then cache=existing; else cache=none; fi
    measure "api-renderer build (incremental cache: $cache)" 1 vp -C apps/web exec astro build --root api-renderer
    measure "api-renderer build (incremental cache from previous build)" 1 vp -C apps/web exec astro build --root api-renderer
    measure "verify API reference links (api-renderer output)" 1 node apps/web/scripts/verify-api-reference-links.mjs apps/web/dist-api
  fi
else
  echo -e "api-reference compile\tskipped (no apps/web/.data/api-reference)\t-\t-\t-\t-" >>"$results"
fi

echo
echo "Local CI baseline at $(git rev-parse --short HEAD)$(git diff --quiet || echo ' (dirty)'), $(date -u +%Y-%m-%dT%H:%MZ)"
echo "$(uname -sm), $(nproc 2>/dev/null || sysctl -n hw.ncpu) CPUs, node $(node --version), pnpm $(pnpm --version)"
echo
# The first run is the cold one: tools keep their own caches (tsgo, Astro
# sync, Vitest) even when Vite+'s task cache is off.
echo "| Step | First run (s) | Median (s) | Min (s) | Max (s) | Runs |"
echo "| --- | --- | --- | --- | --- | --- |"
while IFS=$'\t' read -r label first median min max times; do
  echo "| $label | $first | $median | $min | $max | $times |"
done <"$results"
