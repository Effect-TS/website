#!/usr/bin/env bash
# Decides what a production deployment does, once, from its inputs.
#
# Reads:
#   API_REFERENCE_REMOTE    Production variable; "true" serves current API pages from R2
#   API_REFERENCE_SNAPSHOT  Exact snapshot tag, or empty for the latest published snapshot
#   MIXEDBREAD_SCOPE        markdown, api-reference or all; empty means markdown
#   FORCE_FULL_BUILD        true or false; empty means false
#
# Prints one key=value line per decision, for $GITHUB_OUTPUT:
#   snapshot          Snapshot tag to restore, empty for the latest
#   force             Discard the Astro cache and pass --force to Alchemy
#   compile           Compile API reference data for the website build, the
#                     current channels or the API search index
#   publish_channels  Render current API channels and publish them to R2
#   search_scope      Mixedbread content scope to synchronize
set -euo pipefail

fail() {
  echo "::error::$1" >&2
  exit 1
}

snapshot=${API_REFERENCE_SNAPSHOT:-}
if [[ -n "$snapshot" && ! "$snapshot" =~ ^api-reference-[0-9a-f]{64}$ ]]; then
  fail "API reference snapshot must be a published tag like api-reference-<64 hex characters>."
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

echo "snapshot=$snapshot"
echo "force=$force"
echo "compile=$compile"
echo "publish_channels=$publish_channels"
echo "search_scope=$search_scope"
