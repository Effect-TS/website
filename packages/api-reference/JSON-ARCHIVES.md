# Historical API reference as JSON

Archives are now published as compiled JSON instead of rendered HTML. Each
release gets a permanent dataset in R2 that the Worker can later render on
demand. Delivery is still disabled in production. Readers keep getting the
existing HTML archive until a later change opts releases in.

Publishing a JSON archive never changes the active snapshot, current pages
or search.

```mermaid
flowchart LR
  S[Published snapshot] --> C[Compile]
  C --> E[Export and highlight]
  E --> V[Verify locally and in a browser]
  V --> U[(Modules and index in R2)]
  U --> P[Release pointer, written last]
```

## Publish a release

**Archives are permanent.** Check the export locally first, then run
[Publish historical API reference](../../.github/workflows/api-archive.yml)
on `main` with these inputs

- `snapshot` is a published snapshot tag
- `release` is the exact version of the core `effect` package in it
- `replace_dataset` stays blank for a normal publication

The workflow fails before restoring anything if `release` does not match the
version grammar in `@website/domain/ReleaseVersion` or `replace_dataset` is
not a 64-character hex ID. Publishing then checks that the public upstream
`effect@<release>` tag resolves to the snapshot commit.

### Check locally

Run from the repository root with an authenticated GitHub CLI. Keep the
archive out of the website's current dataset by working in a temporary
directory.

```sh
work=$(mktemp -d)
export API_REFERENCE_STORE="$work/store"
export API_REFERENCE_OUTPUT="$work/bucket"
export API_REFERENCE_RELEASE=4.2.0
vp exec api-reference snapshot restore --repository Effect-TS/website \
  --tag <snapshot tag> --data "$work/data"
vp exec api-reference compile --data "$work/data" --output "$API_REFERENCE_STORE" > "$work/stats.json"
export API_REFERENCE_DATASET=$(jq -er .dataset "$work/stats.json")
node apps/web/scripts/export-api-archive.ts
node apps/web/scripts/verify-api-archive.ts
vp exec playwright install --only-shell chromium
node apps/web/scripts/check-api-archive.mjs
```

`verify-api-archive.ts` checks the export without rendering it.
`check-api-archive.mjs` needs only `API_REFERENCE_OUTPUT`, an absolute path,
and `API_REFERENCE_RELEASE`. It starts Astro dev against the export, loads
the release index, `effect`, `effect/Option` and the largest module in
Chromium at 390px and 1300px, and stops the server on every exit. The OS
picks a free port, so nothing needs configuring.

### Export and published layout

The export is plain JSON, keyed by content digest

- `archive/v1/<channel>/<release>.json` is a pointer naming the archive dataset ID
- `archive/v1/datasets/<id>.json` is the index
- `archive/v1/objects/<digest>.json` holds one module each
- `api-assets/*.css` and `*.js` are the assets the highlighted code references

`publish-archive` reads every file once, verifies each digest against the
compiled store and refuses unexpected files. In R2 it writes

- `archive/v1/modules/<id>/<module id>.json.gz` for each module, gzip by path
- `archive/v1/datasets/<id>.json.gz` for the index
- `api-assets/...` unchanged
- the release pointer last, with `encoding: gzip` and `layout: by-path`

### What the workflow runs

The workflow restores and compiles the snapshot, exports it and runs both
checks. It then uploads with

```sh
vp exec api-reference publish-archive --data <plain export> --release <semver> \
  --store <compiled store> --dataset <compiled dataset digest> \
  [--replace-dataset <archive dataset ID the pointer names now>]
```

and prints the archive dataset ID. `prepare-api` uses the workflow's
`github.token` to download the snapshot release. Only the publish step gets
the R2 credentials, and `.github/scripts/check-workflow-invariants.mjs`
enforces that.

### Rerunning

Every uploaded key contains the archive dataset ID or a content digest, so
uploads are create-only. An existing object must decompress to the same
bytes, or the run fails. A release pointer is created only if absent and
replaced only through an ETag match. That makes a rerun safe

- If the release already names this dataset, the run succeeds without writing
- If a run failed before the pointer, rerun it as is
- If the release names another dataset, the run fails unless `replace_dataset` names it

## Code

- [`ArchiveData.ts`](./src/ArchiveData.ts) holds the archive schemas, keys and
  route parsing shared by the exporter, the publisher and the Worker
- [`ArchivePublish.ts`](./src/ArchivePublish.ts) verifies an export and
  publishes it
- `publish-archive` in [`cli.ts`](./src/cli.ts) wires it to R2 and GitHub

## Repair a release

Run the workflow again with the same snapshot and release, and set
`replace_dataset` to the archive dataset ID the release pointer names now.
`publish-archive` printed it when it published. The pointer moves only if it
still names that ID. The old objects stay in R2.

## Migrate 4.2.0

4.2.0 has an HTML archive only and no JSON pointer in the production bucket.
Run the local check with the snapshot below, then dispatch the workflow on
`main`

```sh
gh workflow run api-archive.yml --ref main \
  -f snapshot=api-reference-474d69746b7f448991c04f595af458a0d69ef3726700202200ce8a66db209aea \
  -f release=4.2.0
```

Leave `replace_dataset` out. That snapshot's v4 revision `b16fde22` is the
upstream `effect@4.2.0` tag. The HTML archive keeps serving 4.2.0 and stays
as the fallback after delivery is enabled.

## Preview delivery

The Worker renders JSON archives only when `API_REFERENCE_JSON_ARCHIVES` is
set. Today that is the `t3/api-json-archive-prototype` preview, which seeds
4.2.0 into its own disposable bucket.

- A missing JSON pointer falls back to the HTML archive
- The Worker only reads R2 and never stores rendered HTML
- Public pages send `Cache-Control: public, max-age=60, s-maxage=86400, must-revalidate`
- Requests with cookies, authorization or a query string get `no-store`
- Errors are never cached

On a preview response, read `CF-Cache-Status` before `Server-Timing`. A
`HIT` can replay timings from an earlier render, so only `MISS`, `EXPIRED`
and `BYPASS` rows describe the Worker.
