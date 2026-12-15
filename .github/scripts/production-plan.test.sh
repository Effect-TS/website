#!/usr/bin/env bash
# Checks every production deployment mode: bash .github/scripts/production-plan.test.sh
set -uo pipefail

plan="$(dirname "$0")/production-plan.sh"
tag="api-reference-$(printf '0%.0s' {1..64})"
active="api-reference-$(printf '1%.0s' {1..64})"
other="api-reference-$(printf '2%.0s' {1..64})"
revision="$(printf 'a%.0s' {1..40})"
moved="$(printf 'b%.0s' {1..40})"
failures=0

# run <remote> <snapshot> <scope> <force> <active source> <active tag> <base> [search-only revision] [website revision]
run() {
  env -i PATH="$PATH" \
    API_REFERENCE_REMOTE="$1" \
    API_REFERENCE_SNAPSHOT="$2" \
    MIXEDBREAD_SCOPE="$3" \
    FORCE_FULL_BUILD="$4" \
    ACTIVE_SOURCE="$5" \
    ACTIVE_TAG="$6" \
    API_REFERENCE_BASE="$7" \
    SEARCH_ONLY_REVISION="${8:-}" \
    WEBSITE_REVISION="${9-$revision}" \
    bash "$plan" 2>&1
}

# expect <name> <expected output> <run arguments...>
expect() {
  local name=$1 expected=$2 actual
  shift 2
  actual=$(run "$@")
  if [[ "$actual" == "$expected" ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name"
    diff <(echo "$expected") <(echo "$actual") | sed 's/^/     /'
    failures=$((failures + 1))
  fi
}

# expect_error <name> <run arguments...>
expect_error() {
  local name=$1
  shift
  if run "$@" > /dev/null; then
    echo "FAIL $name (accepted)"
    failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

# result <snapshot> <tag> <force> <compile> <publish_channels> <search_scope> <record_active> [deploy] [prepare_api]
result() {
  printf 'snapshot=%s\ntag=%s\nforce=%s\ncompile=%s\npublish_channels=%s\nsearch_scope=%s\nrecord_active=%s\ndeploy=%s\nprepare_api=%s' \
    "$1" "$2" "$3" "$4" "$5" "$6" "$7" "${8:-true}" "${9:-true}"
}

# Push to main: no inputs, the recorded snapshot.
expect "push, local pages" "$(result "" "$active" false true false markdown false)" "" "" "" "" marker "$active" ""
expect "push, remote pages" "$(result "" "$active" false false false markdown false)" true "" "" "" marker "$active" ""

# Before the first marker: deploy the latest published snapshot and record it.
expect "push, no marker yet" "$(result "" "$active" false true false markdown true)" "" "" "" "" latest "$active" ""
expect "pin, no marker yet" "$(result "$tag" "$tag" false true false all true)" "" "$tag" markdown false latest "$active" ""

# Manual dispatch.
expect "manual, local pages" "$(result "" "$active" false true false markdown false)" "" "" markdown false marker "$active" ""
expect "manual, local pages, API search" "$(result "" "$active" false true false api-reference false)" "" "" api-reference false marker "$active" ""
expect "manual, local pages, snapshot" "$(result "$tag" "$tag" false true false all true)" "" "$tag" all false marker "$active" ""
expect "manual, local pages, force" "$(result "" "$active" true true false markdown false)" "" "" markdown true marker "$active" ""
expect "manual, remote pages" "$(result "" "$active" false false false markdown false)" true "" markdown false marker "$active" ""
expect "manual, remote pages, API search" "$(result "" "$active" false true false api-reference false)" true "" api-reference false marker "$active" ""
expect "manual, remote pages, all search" "$(result "" "$active" false true false all false)" true "" all false marker "$active" ""
expect "manual, remote pages, force" "$(result "" "$active" true true true markdown false)" true "" markdown true marker "$active" ""
expect "manual, remote pages, snapshot and force" "$(result "$tag" "$tag" true true true all true)" true "$tag" all true marker "$active" ""
expect "remote variable other than true is local" "$(result "" "$active" false true false markdown false)" false "" markdown false marker "$active" ""

# A pin, rollbacks included, indexes API pages and records the marker.
expect "pin with markdown search indexes all" "$(result "$tag" "$tag" false true true all true)" true "$tag" markdown false marker "$active" ""
expect "pin with empty scope indexes all" "$(result "$tag" "$tag" false true false all true)" "" "$tag" "" "" marker "$active" ""
expect "pin of the active snapshot still records" "$(result "$active" "$active" false true true all true)" true "$active" markdown false marker "$active" ""

# Publish workflow call: new snapshot, API search.
expect "publish, local pages" "$(result "$tag" "$tag" false true false api-reference true)" "" "$tag" api-reference "" marker "$active" ""
expect "publish, remote pages" "$(result "$tag" "$tag" false true true api-reference true)" true "$tag" api-reference "" marker "$active" ""
expect "publish, base still active" "$(result "$tag" "$tag" false true true api-reference true)" true "$tag" api-reference "" marker "$active" "$active"
expect "publish rerun, snapshot already recorded" "$(result "$tag" "$tag" false true true api-reference true)" true "$tag" api-reference "" marker "$tag" "$active"
expect "publish, first snapshot" "$(result "$tag" "$tag" false true false api-reference true)" "" "$tag" api-reference "" none "" ""

# Search-only retry: index the recorded snapshot, deploy and record nothing,
# and restore the snapshot only to index API pages.
expect "search retry, markdown" "$(result "" "$active" false false false markdown false false false)" "" "" markdown false marker "$active" "" "$revision"
expect "search retry, markdown, remote pages" "$(result "" "$active" false false false markdown false false false)" true "" markdown "" marker "$active" "" "$revision"
expect "search retry, API pages" "$(result "" "$active" false true false api-reference false false true)" true "" api-reference false marker "$active" "" "$revision"
expect "search retry, all" "$(result "" "$active" false true false all false false true)" "" "" all false marker "$active" "" "$revision"
expect "empty search-only revision deploys" "$(result "" "$active" false true false markdown false)" "" "" markdown false marker "$active" "" ""

expect_error "search retry with a pinned snapshot" true "$tag" markdown false marker "$active" "" "$revision"
expect_error "search retry with a base" true "$tag" api-reference false marker "$active" "$active" "$revision"
expect_error "search retry with force" true "" markdown true marker "$active" "" "$revision"
expect_error "search retry before the first marker" true "" markdown false latest "$active" "" "$revision"
expect_error "search retry with nothing published" true "" markdown false none "" "" "$revision"
expect_error "search retry after main moved" true "" markdown false marker "$active" "" "$moved"
expect_error "search retry without a website revision" true "" markdown false marker "$active" "" "$revision" ""
expect_error "search retry with a boolean" true "" markdown false marker "$active" "" true
expect_error "search retry with a short SHA" true "" markdown false marker "$active" "" "${revision:0:7}"
expect_error "search retry with an uppercase SHA" true "" markdown false marker "$active" "" "${revision^^}"
expect_error "search retry with trailing text" true "" markdown false marker "$active" "" "$revision x"

# Rejected input never reaches the log.
if run true "" markdown false marker "$active" "" "$revision injected" | grep -q injected; then
  echo "FAIL rejected search-only revision is not echoed"
  failures=$((failures + 1))
else
  echo "ok   rejected search-only revision is not echoed"
fi

expect_error "publish, base replaced by a rollback" true "$tag" api-reference "" marker "$other" "$active"
expect_error "publish rerun, another snapshot recorded since" true "$tag" api-reference "" marker "$other" "$active"
expect_error "unpinned with a base" true "" api-reference "" marker "$other" "$active"
expect_error "unpinned with the active snapshot as base" true "" api-reference "" marker "$active" "$active"
expect_error "unpinned with a base, nothing active" true "" api-reference "" none "" "$active"
expect_error "publish, base with no active snapshot" true "$tag" api-reference "" none "" "$active"
expect_error "malformed base" true "$tag" api-reference "" marker "$active" "api-reference-latest"
expect_error "unpinned with no published snapshot" "" "" "" "" none "" ""
expect_error "missing active source" "" "" "" "" "" "$active" ""
expect_error "unknown active source" "" "" "" "" newest "$active" ""
expect_error "marker without a tag" "" "" "" "" marker "" ""
expect_error "none with a tag" "" "$tag" "" "" none "$active" ""
expect_error "unknown scope" "" "" docs false marker "$active" ""
expect_error "non-boolean force" "" "" markdown yes marker "$active" ""
expect_error "malformed snapshot" "" "api-reference-latest" markdown false marker "$active" ""
expect_error "snapshot with trailing text" "" "$tag x" markdown false marker "$active" ""

if ((failures > 0)); then
  echo "$failures failing case(s)"
  exit 1
fi
