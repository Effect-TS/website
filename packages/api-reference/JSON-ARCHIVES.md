# Historical API pages from compiled JSON

Start with the existing 4.2.0 snapshot. Keep current documentation static,
search limited to current releases, and the published HTML archive available
throughout the experiment. No production changes belong in the prototype.

## How a page reaches a reader

```mermaid
flowchart LR
  S[Verified snapshot] --> C[Compile and highlight once]
  C --> D[(Module JSON and release index)]
  D --> P[Publish release pointer last]
  R[Archive URL] --> E{Edge cache?}
  E -->|HIT| B[Browser]
  E -->|MISS or EXPIRED| L{JSON pointer?}
  L -->|Absent| F[Existing HTML archive]
  L -->|Present| M[Verified release index, memoized per isolate]
  D --> M
  M --> A[Shared Astro templates]
  L -->|Module GET only| O[Read module in parallel]
  O -->|Verify against index| A
  A -->|Streamed| B
```

The Worker only reads R2. Every miss renders the page again and streams it.
Opening the release index does not render hundreds of modules, and a module
page reads one module document.

Each isolate keeps one verified dataset, keyed by bucket and index digest.
Moving between pages of the same release reuses it instead of reading and
hashing the index again. A different release or digest replaces it.

## Cache policy and invalidation

Public archive pages send `Cache-Control: public, max-age=60, s-maxage=86400, must-revalidate`.
Browsers can reuse a page for one minute and Cloudflare can keep it fresh
for one day. Expired pages require a fresh response. Neither stale-while-revalidate
nor stale-if-error is enabled. Ineligible requests such as those with cookies,
authorization or query strings get `no-store` when they reach the Worker.

Each Worker version of the prototype preview starts with a fresh edge cache.
The tagged purge also covers changes to the R2 data within a Worker version.
Production and other previews still share cached responses across versions.

The prototype preview tags public pages with `api-archive` and a release tag
such as `api-archive-v4-4.2.0`. When the rendering inputs or seed change,
Alchemy waits for the Worker and R2 upload, then calls the Worker's authenticated
purge endpoint. It purges the archive tag only and checks that Cloudflare accepted
the purge before reporting success. The command cannot select other tags.
Only the prototype stack provides the secret. An unrelated content edit does
not trigger this purge. Browser copies can remain fresh for up to a minute.
If purging fails, fix the failure and rerun the deployment. Production deployment
is outside this experiment.

## Parallel reads

The preview seed writes one compressed document for each module ID under
`archive/v1/modules/<dataset>/<channel>/<package>/<module>.json.gz`.
It uploads the verified index next and publishes the release pointer with
`layout: "by-path"` last. Once the Worker knows the dataset, it can fetch
the index and module together. It checks membership and verifies the decompressed
module against the index digest for that entry before rendering. Older pointers
still use the sequential content-addressed lookup.

A module-shaped URL absent from the index can cost one extra R2 read.
Index, package and HEAD requests skip the module read entirely. The 4.2.0
trial writes 834 module documents instead of 832 distinct content hashes.
The two duplicate objects add 195 compressed bytes. The local exporter
keeps its original deduplicated format.

## Reproduce the local experiment

From the repository root, use an authenticated GitHub CLI and the installed
workspace dependencies. Keep this snapshot separate from the website's
current dataset. These commands put the archive in a temporary directory.

```sh
work=$(mktemp -d)
export API_REFERENCE_STORE="$work/store"
export API_REFERENCE_OUTPUT="$work/bucket"
export API_REFERENCE_RELEASE=4.2.0
vp exec api-reference snapshot restore --repository Effect-TS/website \
  --tag api-reference-474d69746b7f448991c04f595af458a0d69ef3726700202200ce8a66db209aea \
  --data "$work/data"
vp exec api-reference compile --data "$work/data" --output "$API_REFERENCE_STORE" > "$work/stats.json"
export API_REFERENCE_DATASET=$(jq -er .dataset "$work/stats.json")
node apps/web/scripts/export-api-archive.ts
```

## Check the archive route locally

Serve the exported directory in place of R2 with Astro dev, then run the
check against it from a second terminal. It needs no website revision.

```sh
API_REFERENCE_REMOTE=true API_REFERENCE_JSON_ARCHIVES=true \
  API_REFERENCE_LOCAL_BUCKET="$API_REFERENCE_OUTPUT" \
  vp -C apps/web exec astro dev --ignore-lock --port 4321

node apps/web/scripts/smoke-json-archives.ts http://127.0.0.1:4321
```

It follows links from the release index to `effect` and `effect/Array`,
the way a reader would, and fails when:

- `releases.json` does not list the release
- A page is not a public, release-tagged HTML response with `pointer`,
  `index`, `astro` and, on modules, `module` in `Server-Timing`
- The release picker, module heading or highlighted code is missing
- A `/api-assets` file the module page references does not load
- Any archive link on the module page fails a `HEAD` request
- An unknown module or missing release does not return `404`

Set `API_REFERENCE_SMOKE_MODULE=Option` to check another module, or
`API_REFERENCE_RELEASE` and `API_REFERENCE_CHANNEL` for another export.
Unit tests under `apps/web/test/features/api-reference` cover caching,
memoization, `HEAD`, corrupt data, read-only storage and legacy fallback
against fixtures. Development timings do not predict production Worker
performance.

`astro` covers the time from the start of the Astro `GET` until it returns a
`Response`. The body streams after that, so `astro` leaves out the time to
send the rest of the page.

## What the earlier R2 cache prototype showed

The first prototype stored rendered HTML in R2. It was removed in favor of
streaming and the edge cache, but these results still apply:

- Schema produced 9.07 MB of HTML in Astro dev
- A missing precompiled Option signature returned `503` with `no-store`.
  Restoring the pointer recovered the page
- `HEAD` checks the route against the release index without rendering
- The picker merges JSON and legacy releases. A missing JSON pointer keeps
  the existing HTML route available

## Measure the PR preview

The `t3/api-json-archive-prototype` preview uses its own disposable R2 bucket.
Wait for the Cloudflare preview comment before testing. Current pages still
come from the normal website build. The archive uses the 4.2.0 snapshot.

Set `PREVIEW` to the Worker URL from the comment, without a trailing slash.
Run this from the same machine for each comparison.

```sh
: "${PREVIEW:?Set PREVIEW to the PR Worker URL}"
for page in effect/Option effect/Effect effect/Schema effect/ui/html/Markdown; do
  for attempt in 1 2 3; do
    curl -fsS --compressed -o /dev/null \
      -w "$page $attempt %{http_code} %header{cf-cache-status} %header{cf-ray} first=%{time_starttransfer}s total=%{time_total}s bytes=%{size_download} timing=%header{server-timing}\n" \
      "$PREVIEW/docs/v4/api/releases/4.2.0/$page"
  done
done
```

Read `CF-Cache-Status` before `Server-Timing`. `MISS`, `EXPIRED` and `BYPASS`
can show Worker timings. A `HIT` can replay the `Server-Timing` header
stored with the cached page, so its timings describe an earlier render.
Use `HIT` rows only for the edge-served time to first byte. If the first
request hits, choose another module.

Within one isolate, the first page of a release pays for the `index` read
and hash. Later pages of that release reuse it, so compare `index` across
navigation. The `gzip-by-path` module timing overlaps the index timing.
Do not add those durations together. Requests can land on different isolates,
so a repeated cost does not by itself mean the memo failed.

A query string bypasses caching and cannot measure the cost of filling it.
Keep the Cloudflare location (the suffix of `CF-Ray`) with each timing.
Compare the same path on `https://effect.website` for the static baseline.
The client timings include the network. Use the preview Worker's metrics
to check CPU time, request duration and errors separately.

## Implementation sequence

1. **Export a release locally.** Validate the existing dataset and release.
   Resolve links and highlight signatures and examples at publication time.
   Store a versioned index and content-addressed module documents. Hash the
   final bytes, including highlighted markup. Measure actual reuse across
   releases before promising storage savings.
2. **Render on demand behind an opt-in flag.** Share the index, package
   and module views with static pages. Use the release index for navigation
   and read only the requested module. Keep TypeDoc, the highlighter and
   filesystem access outside the Worker. Preserve existing URLs and anchors.
3. **Stream public HTML through the edge cache.** Keep R2 read-only and
   store no rendered HTML. Send a short browser TTL and a one-day edge
   TTL on public responses only. Never cache errors or personalized content.
   A missing pointer selects the existing HTML route. Treat malformed data as
   a publication failure and surface it separately from an unknown page.
4. **Validate locally and on an isolated Worker.** Use a separate test bucket.
   The production bucket is only bound to production. Include the opt-in
   flag and renderer identity in Alchemy's build inputs before rollout.
   Keep the JSON dataset and snippet assets immutable.
5. **Canary one release.** Only after the checks below pass, extend the
   archive workflow to stage verified objects and assets, then the index,
   then conditionally update the pointer with an ETag guard. Keep the release
   picker working for HTML-only and JSON-backed releases. Observe 4.2.0
   before opting any other release in. Roll back by restoring the previous
   pointer or disabling the route and redeploying. Retain the HTML fallback.

## Decision gates

| Check       | Evidence needed                                                                                                                                                                                                                                                                         |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI parity   | Compare the archive root, package, Option, Effect, Schema and the largest page against static HTML at 390px and 1300px. Check themes, code assets, copy and playground controls, navigation, release switching and deep links.                                                          |
| Correctness | Verify every route and fragment before switching the pointer. Exercise missing and corrupt objects, unsupported formats, HEAD and rollback. Confirm the Worker never writes to R2.                                                                                                      |
| Reuse       | Navigating within a release reuses the isolate's verified index. A changed bucket or index digest replaces it. Edge `HIT`s while fresh skip the Worker. Two releases cannot share the wrong page.                                                                                       |
| Runtime     | Compare `MISS` and `HIT` time to first byte, `Server-Timing` phases on misses, CPU, peak memory, bundle size and R2 reads with the static baseline. Include simultaneous misses. Stay within [Worker limits](https://developers.cloudflare.com/workers/platform/limits/) with headroom. |
| Cost        | Compare highlighted JSON storage and R2 reads per miss with the static archive. Weigh edge hit rate against Worker CPU at observed traffic.                                                                                                                                             |

The original 4.2.0 baseline was 878 pages and 379.9 MB of HTML versus
25.8 MB of compiled JSON before highlighting, excluding shared assets.
Those are local artifact sizes, not measurements of network transfer or
the proposed storage footprint.

## First export of 4.2.0

The local exporter produced **120.9 MB** including 17,360 highlighted
snippets and their two shared assets. One 4.97 MB signature used the plain
text fallback. The index references 832 distinct objects for 834 modules.

With no rendered HTML in R2, storage stays at the exported JSON and assets.
The earlier R2 cache would have added about 390 MB per website build at full
coverage. The cost moves to Worker CPU on edge misses instead, so measure it
with real traffic before rollout.

## Compressed preview trial

The local exporter still writes plain JSON. The preview seed compresses the
index and module objects with gzip level 4. It uploads them under separate
`.json.gz` keys before publishing a plain release pointer with
`encoding: "gzip"`. The Worker verifies the digest of the decompressed
JSON. A pointer without an encoding continues to select plain JSON.

The simulated 4.2.0 upload totaled 8.96 MB for 834 compressed modules, one
compressed index, two shared assets and one pointer. Older objects remain
in the disposable preview bucket. This measures one upload, not total bucket
occupancy or the size of the HTML sent to visitors.

On a fresh Worker response, look for `desc=gzip-by-path` on the module metric
in `Server-Timing`. Compare the module duration and end-to-end timings
with the sequential gzip preview at `c8d07a76`. The module duration includes
reading, decompressing, verifying and preparing that document. The Worker
clock can stay fixed during CPU work, so these durations cannot measure CPU.
