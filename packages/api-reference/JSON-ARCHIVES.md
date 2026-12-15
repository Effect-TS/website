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
  R[Archive URL] --> L{JSON pointer?}
  L -->|Absent| F[Existing HTML archive]
  L -->|Present| H{Cached page?}
  H -->|Hit| B[Browser]
  H -->|Miss| A[Shared Astro templates]
  D --> A
  A --> B
  A --> W[(Shared HTML cache)]
  W --> H
```

The cache unit is one **page** for a release, dataset and website build.
Opening the release index does not render hundreds of modules. A different
reader requesting the same module can reuse the first render once written.
[R2 writes are globally visible](https://developers.cloudflare.com/r2/reference/consistency/).
Simultaneous cold requests may still render twice. Measure that before
introducing coordination. A failed cache write must leave the page usable.

## Reproduce the local experiment

From the repository root, use an authenticated GitHub CLI and the installed
workspace dependencies. Keep this snapshot separate from the website's
current dataset. These commands put the archive and its cache in a temporary directory.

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
API_REFERENCE_LOCAL_BUCKET="$API_REFERENCE_OUTPUT" node apps/web/scripts/smoke-json-archives.ts
```

The smoke test starts Astro locally and uses a directory in place of R2.
Look for a `MISS` followed by a `HIT` with identical HTML for the index,
package and module. The harness supplies the opt-in flag and a fresh revision.
Run it with `API_REFERENCE_SMOKE_MODULE=Option` to change the module.
Development timings do not predict production Worker performance.

## What the prototype verified

- The 4.2.0 index, package and Schema pages returned byte-identical HTML
  on the second request. Schema produced 9.07 MB in Astro dev. The cache
  buffers up to 10 MiB of HTML per response and streams larger pages without
  saving them. This limit does not account for the renderer's memory or
  concurrent requests.
- A missing precompiled Option signature returned `503` with `no-store`
  and left the cache empty. Restoring the pointer recovered the page.
- A cold `HEAD` checks the route against the release index without rendering.
  The picker merges JSON and legacy releases. A missing JSON pointer keeps
  the existing HTML route available.
- Requests with only PostHog cookies can read existing public pages. They
  cannot populate the cache. Authorization, other cookies and query strings
  bypass it. A cold request waits for the cache write before returning.

## Measure the PR preview

The `t3/api-json-archive-prototype` preview uses its own disposable R2 bucket.
Wait for the Cloudflare preview comment before testing. Current pages still
come from the normal website build. The archive uses the 4.2.0 snapshot.

Start with a module no one has visited on this build. Set `PREVIEW` to the
Worker URL from the comment, without a trailing slash. Run this from the
same machine for each comparison.

```sh
: "${PREVIEW:?Set PREVIEW to the PR Worker URL}"
for page in effect/Option effect/Effect effect/Schema effect/ui/html/Markdown; do
  for attempt in 1 2 3; do
    curl -fsS --compressed -o /dev/null \
      -w "$page $attempt %{http_code} %header{x-archive-cache} %header{cf-ray} first=%{time_starttransfer}s total=%{time_total}s bytes=%{size_download}\n" \
      "$PREVIEW/docs/v4/api/releases/4.2.0/$page"
  done
done
```

Read `X-Archive-Cache` on every response. Only a `MISS` followed by a `HIT`
measures both paths. If the first request hits, choose another module.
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
3. **Cache public HTML.** Resolve the release pointer before reading the
   cache. Key by website build, dataset, release and canonical page. Never
   persist errors, partial streams or personalized content. A missing pointer
   selects the existing HTML route. Treat malformed data as a publication
   failure and surface it separately from an unknown page.
4. **Validate locally and on an isolated Worker.** Use a separate test bucket.
   The production bucket is only bound to production. Include the opt-in
   flag and renderer identity in Alchemy's build inputs before rollout.
   Keep the JSON dataset and snippet assets immutable and give disposable
   HTML its own cleanup policy.
5. **Canary one release.** Only after the checks below pass, extend the
   archive workflow to stage verified objects and assets, then the index,
   then conditionally update the pointer with an ETag guard. Keep the release
   picker working for HTML-only and JSON-backed releases. Observe 4.2.0
   before opting any other release in. Roll back by restoring the previous
   pointer or disabling the route and redeploying. Retain the HTML fallback.

## Decision gates

| Check       | Evidence needed                                                                                                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI parity   | Compare the archive root, package, Option, Effect, Schema and the largest page against static HTML at 390px and 1300px. Check themes, code assets, copy and playground controls, navigation, release switching and deep links.                     |
| Correctness | Verify every route and fragment before switching the pointer. Exercise missing and corrupt objects, unsupported formats, failed writes, HEAD and rollback.                                                                                         |
| Reuse       | A second request from a fresh isolate reads cached HTML without fetching the module or rendering. A changed build or dataset misses. Two releases cannot share the wrong page.                                                                     |
| Runtime     | Compare cold and warm time to first byte, CPU, peak memory, bundle size and R2 reads with the static baseline. Include simultaneous misses. Stay within [Worker limits](https://developers.cloudflare.com/workers/platform/limits/) with headroom. |
| Cost        | Compare highlighted JSON plus cached HTML at observed page coverage with the static archive. Include storage for stale build keys and R2 operation counts.                                                                                         |

The original 4.2.0 baseline was 878 pages and 379.9 MB of HTML versus
25.8 MB of compiled JSON before highlighting, excluding shared assets.
Those are local artifact sizes, not measurements of network transfer or
the proposed storage footprint.

## First export of 4.2.0

The local exporter produced **120.9 MB** including 17,360 highlighted
snippets and their two shared assets. One 4.97 MB signature used the plain
text fallback. The index references 832 distinct objects for 834 modules.

The storage advantage depends on cache coverage. Using the static HTML as
a proxy for SSR output, storing every page in the prototype's JSON cache
envelope would add about 390 MB before headers. Combined storage would cross
the original 379.9 MB at roughly **66% of cached bytes** for a single website
build. A few large modules can account for more bytes than many small pages.
Measure actual traffic and expire obsolete cache generations before rollout.
