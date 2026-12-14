#!/usr/bin/env bash
# Checks every production deployment mode: bash .github/scripts/production-plan.test.sh
set -uo pipefail

plan="$(dirname "$0")/production-plan.sh"
tag="api-reference-$(printf '0%.0s' {1..64})"
failures=0

# expect <name> <remote> <snapshot> <scope> <force> <expected output>
expect() {
  local name=$1 expected=$6 actual
  actual=$(env -i PATH="$PATH" \
    API_REFERENCE_REMOTE="$2" \
    API_REFERENCE_SNAPSHOT="$3" \
    MIXEDBREAD_SCOPE="$4" \
    FORCE_FULL_BUILD="$5" \
    bash "$plan" 2>&1)
  if [[ "$actual" == "$expected" ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name"
    diff <(echo "$expected") <(echo "$actual") | sed 's/^/     /'
    failures=$((failures + 1))
  fi
}

# expect_error <name> <remote> <snapshot> <scope> <force>
expect_error() {
  if env -i PATH="$PATH" \
    API_REFERENCE_REMOTE="$2" \
    API_REFERENCE_SNAPSHOT="$3" \
    MIXEDBREAD_SCOPE="$4" \
    FORCE_FULL_BUILD="$5" \
    bash "$plan" > /dev/null 2>&1; then
    echo "FAIL $1 (accepted)"
    failures=$((failures + 1))
  else
    echo "ok   $1"
  fi
}

result() {
  printf 'snapshot=%s\nforce=%s\ncompile=%s\npublish_channels=%s\nsearch_scope=%s' "$@"
}

# Push to main: no inputs.
expect "push, local pages" "" "" "" "" "$(result "" false true false markdown)"
expect "push, remote pages" true "" "" "" "$(result "" false false false markdown)"

# Manual dispatch.
expect "manual, local pages" "" "" markdown false "$(result "" false true false markdown)"
expect "manual, local pages, API search" "" "" api-reference false "$(result "" false true false api-reference)"
expect "manual, local pages, snapshot" "" "$tag" all false "$(result "$tag" false true false all)"
expect "manual, local pages, force" "" "" markdown true "$(result "" true true false markdown)"
expect "manual, remote pages" true "" markdown false "$(result "" false false false markdown)"
expect "manual, remote pages, API search" true "" api-reference false "$(result "" false true false api-reference)"
expect "manual, remote pages, all search" true "" all false "$(result "" false true false all)"
expect "manual, remote pages, snapshot" true "$tag" markdown false "$(result "$tag" false true true markdown)"
expect "manual, remote pages, force" true "" markdown true "$(result "" true true true markdown)"
expect "manual, remote pages, snapshot and force" true "$tag" all true "$(result "$tag" true true true all)"
expect "remote variable other than true is local" false "" markdown false "$(result "" false true false markdown)"

# Publish workflow call: new snapshot, API search.
expect "publish, local pages" "" "$tag" api-reference "" "$(result "$tag" false true false api-reference)"
expect "publish, remote pages" true "$tag" api-reference "" "$(result "$tag" false true true api-reference)"

expect_error "unknown scope" "" "" docs false
expect_error "non-boolean force" "" "" markdown yes
expect_error "malformed snapshot" "" "api-reference-latest" markdown false
expect_error "snapshot with trailing text" "" "$tag x" markdown false

if ((failures > 0)); then
  echo "$failures failing case(s)"
  exit 1
fi
