#!/usr/bin/env bash
# Decides what a production deployment does, once, from its inputs. Runs under
# the production lock, so the active snapshot cannot change until it finishes.
#
# Reads:
#   API_REFERENCE_REMOTE    Production variable; "true" serves current API pages from R2
#   API_REFERENCE_SNAPSHOT  Exact snapshot tag to pin, or empty for the active snapshot
#   API_REFERENCE_BASE      Active snapshot a single-channel Publish paired with, or empty
#   ACTIVE_SOURCE           `snapshot active` source: marker, latest or none
#   ACTIVE_TAG              `snapshot active` tag, empty when the source is none
#   MIXEDBREAD_SCOPE        markdown, api-reference or all; empty means markdown
#   FORCE_FULL_BUILD        true or false; empty means false
#   WEBSITE_REVISION        Validated current origin/main commit this run checked out
#   SEARCH_ONLY_REVISION    Empty to deploy. The full website SHA of a deployment
#                           whose search sync failed to re-synchronize search
#                           only, for that revision and the recorded active
#                           snapshot. Must equal WEBSITE_REVISION
#
# Prints one key=value line per decision, for $GITHUB_OUTPUT:
#   snapshot          Pinned snapshot tag, empty when unpinned
#   tag               Snapshot tag to restore, deploy and record
#   force             Discard the Astro cache and pass --force to Alchemy
#   compile           Compile API reference data for the website build, the
#                     current channels or the API search index
#   publish_channels  Render current API channels and publish them to R2
#   search_scope      Mixedbread content scope to synchronize
#   record_active     Record tag as the active snapshot after the deploy
#   deploy            Build and deploy the website
#   prepare_api       Restore the snapshot (and compile when compile is true)
set -euo pipefail

fail() {
  echo "::error::$1" >&2
  exit 1
}

tag_pattern='^api-reference-[0-9a-f]{64}$'

snapshot=${API_REFERENCE_SNAPSHOT:-}
if [[ -n "$snapshot" && ! "$snapshot" =~ $tag_pattern ]]; then
  fail "API reference snapshot must be a published tag like api-reference-<64 hex characters>."
fi

base=${API_REFERENCE_BASE:-}
if [[ -n "$base" && ! "$base" =~ $tag_pattern ]]; then
  fail "API reference base must be a published tag like api-reference-<64 hex characters>."
fi
# Only Publish sets a base, and always with the snapshot it pins.
if [[ -n "$base" && -z "$snapshot" ]]; then
  fail "API reference base $base requires an API reference snapshot to pin."
fi

active_source=${ACTIVE_SOURCE:-}
active_tag=${ACTIVE_TAG:-}
case "$active_source" in
  marker | latest)
    [[ "$active_tag" =~ $tag_pattern ]] || fail "Active API reference snapshot ($active_source) has an invalid tag '$active_tag'."
    ;;
  none)
    [[ -z "$active_tag" ]] || fail "Active API reference snapshot source none must have an empty tag."
    ;;
  *) fail "Active API reference snapshot source must be marker, latest or none, received '$active_source'." ;;
esac

# Publish paired one new channel with the other channel of the snapshot that
# was active then. A rollback or deploy since then would be undone. A rerun
# after this run already recorded its snapshot (search failed, for example)
# finds that snapshot active instead of the base, which changes nothing.
if [[ -n "$base" && "$base" != "$active_tag" && "$snapshot" != "$active_tag" ]]; then
  fail "Snapshot $snapshot pairs with $base, but production now serves ${active_tag:-nothing}. Another deployment or a rollback changed it after Publish started. Run Publish again for the same Effect commit to pair with the current snapshot."
fi

# The retry names the revision whose sync failed, so it never indexes
# markdown of a newer main revision that was not deployed. Never echo the
# raw input.
search_only=false
search_only_revision=${SEARCH_ONLY_REVISION:-}
if [[ -n "$search_only_revision" ]]; then
  [[ "$search_only_revision" =~ ^[0-9a-f]{40}$ ]] || fail "Search-only revision must be a full lowercase commit SHA."
  [[ "${WEBSITE_REVISION:-}" =~ ^[0-9a-f]{40}$ ]] || fail "Website revision must be a full lowercase commit SHA."
  if [[ "$search_only_revision" != "$WEBSITE_REVISION" ]]; then
    fail "Search-only revision does not match the current main revision $WEBSITE_REVISION. Main moved since that deployment, so its search cannot be retried alone. Deploy the current main revision instead."
  fi
  search_only=true
fi

# A search retry indexes what production already serves: the recorded
# snapshot, never a pin, a rebuild or the latest release without a marker.
if [[ "$search_only" == "true" ]]; then
  [[ -z "$snapshot" ]] || fail "A search-only retry indexes the active snapshot; leave the API reference snapshot empty."
  [[ -z "$base" ]] || fail "A search-only retry cannot pair with an API reference base."
  [[ "${FORCE_FULL_BUILD:-false}" == "false" ]] || fail "A search-only retry does not build; leave force full build off."
  [[ "$active_source" == "marker" ]] || fail "A search-only retry needs a recorded active snapshot marker. Deploy production first."
fi

tag=${snapshot:-$active_tag}
if [[ -z "$tag" ]]; then
  fail "No published API reference snapshot exists. Run Publish manually with both released revisions to create the first one."
fi

force=${FORCE_FULL_BUILD:-false}
case "$force" in
  true | false) ;;
  *) fail "Force full build must be true or false, received '$force'." ;;
esac

search_scope=${MIXEDBREAD_SCOPE:-markdown}
case "$search_scope" in
  markdown | api-reference | all) ;;
  *) fail "Mixedbread scope must be markdown, api-reference or all, received '$search_scope'." ;;
esac

# A pin changes the API pages search returns, so it always indexes them.
if [[ -n "$snapshot" && "$search_scope" == "markdown" ]]; then
  search_scope=all
fi

remote=false
if [[ "${API_REFERENCE_REMOTE:-}" == "true" ]]; then
  remote=true
fi

# Current API pages change only with a new snapshot or a full build.
refresh_api=false
if [[ -n "$snapshot" || "$force" == "true" ]]; then
  refresh_api=true
fi

# The website renders current API pages unless R2 serves them, and then it
# only needs compiled data to refresh R2 or to index API pages for search.
compile=$refresh_api
if [[ "$remote" == "false" || "$search_scope" != "markdown" ]]; then
  compile=true
fi

publish_channels=false
if [[ "$remote" == "true" && "$refresh_api" == "true" ]]; then
  publish_channels=true
fi

# Record on a pin, which also covers rollbacks, and once to bootstrap the
# marker. An unpinned deploy of the recorded snapshot changes nothing.
record_active=false
if [[ -n "$snapshot" || "$active_source" != "marker" ]]; then
  record_active=true
fi

deploy=true
prepare_api=true
if [[ "$search_only" == "true" ]]; then
  deploy=false
  publish_channels=false
  record_active=false
  # Only API pages in the index need the snapshot, then compiled.
  compile=false
  if [[ "$search_scope" != "markdown" ]]; then
    compile=true
  fi
  prepare_api=$compile
fi

echo "snapshot=$snapshot"
echo "tag=$tag"
echo "force=$force"
echo "compile=$compile"
echo "publish_channels=$publish_channels"
echo "search_scope=$search_scope"
echo "record_active=$record_active"
echo "deploy=$deploy"
echo "prepare_api=$prepare_api"
