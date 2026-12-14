# GitHub Actions workflows

What each workflow does, who it trusts and how to recover a failed run. The
rules live as commented checks in `.github/scripts/check-workflow-invariants.mjs`.
Update this guide in the same pull request as a rule change.

## Map

```mermaid
flowchart LR
  PR[pull_request] --> check["check.yml<br/>Check, Test"]
  PRT[pull_request_target] --> preview["preview.yml<br/>authorize, deploy pr-N"]
  PUSH[push to main] --> production["production.yml<br/>check, plan, deploy prod"]
  RD[Effect dispatch] --> publish["publish.yml<br/>resolve, publish release"]
  WD[manual dispatch] --> check & production & publish & archive["api-archive.yml<br/>historical render"]
  production -- "website_ref" --> check
  publish -- "snapshot, base" --> production
  publish --> REL[(GitHub release<br/>api-reference-ID)]
  REL --> production & preview & archive
  production -- "record-active" --> MARK[(active marker)]
  MARK --> production & preview & publish
```

`publish.yml` generates API reference data from Effect source and publishes it
as a release `api-reference-ID`. Production, previews and archives restore a
release, and Check restores none. A preview regenerates whenever its
generator digest differs from the active snapshot's, whether or not the pull
request touched the generator. Otherwise production and previews use the
**active** snapshot.

| Workflow          | Starts on                                          | Does                                                                       |
| ----------------- | -------------------------------------------------- | -------------------------------------------------------------------------- |
| `check.yml`       | pull request, manual dispatch, `production.yml`    | `vp run check`, `vp test` and `vp run lint:workflows`                      |
| `preview.yml`     | `pull_request_target`                              | authorizes, deploys stage `pr-N` and destroys it when the PR closes        |
| `production.yml`  | push to main, manual dispatch, `publish.yml`       | gates on `check.yml`, plans, deploys `--stage prod`, records, syncs search |
| `publish.yml`     | `repository_dispatch` from Effect, manual dispatch | resolves the snapshot, publishes a new release, calls `production.yml`     |
| `api-archive.yml` | manual dispatch on main                            | renders one snapshot as a historical release and uploads it to R2          |

Production and archive runs use the `Production` environment. Groups
`production` and `publish-api-reference` queue up to 100 runs in order.

## Permissions and trust

Every workflow sets top-level `permissions`. Write grants must appear in
`WRITE_PERMISSIONS` in the invariant checker, which allows four.

- `publish.yml` `publish-snapshot` gets `contents: write` for the release
- `preview.yml` `deploy` gets `pull-requests: write` for the PR comment
- `production.yml` `deploy` gets `deployments: write` for the marker
- `publish.yml` `deploy-production` gets `deployments: write` for the call,
  since a called workflow gets at most its caller's grants

`check.yml` reads contents and sees no secrets. `preview.yml` always runs
main's copy. Its `deploy` job runs `runVerify` from the trusted checkout
first, which re-reads the pull request and requires it open, based on main
and at the same head. `trusted` runs need an author with write access or a
same-repository pull request from the Janitor app, matched by its immutable
user ID rather than its login. `fork` runs need a reviewer's approval, which trusts the whole diff with the
preview secrets. A new push cancels the run. Previews never save a cache,
because `pull_request_target` shares main's cache scope.

## Active snapshot

The marker is a GitHub deployment in `Production` with task
`api-reference-active`. With no marker, the source is `latest` (the newest
release) or `none` (no releases yet).

Production's `deploy` job reads it once under the `production` lock. Only that
job writes it, with `record-active`, after the deploy step succeeds and before
the Mixedbread sync. Pins and rollbacks always record. An unpinned push of the
recorded snapshot writes nothing.

While the source is `latest`, Publish refuses new releases. Bootstrap the
first marker once. With no marker and no release (`none`), Publish publishes
the first release without a base check and the production run it calls
records the first marker.

```sh
gh workflow run production.yml --ref main
```

To roll back, pin an earlier release, which deploys, records and indexes it.
Copy its ID from `gh release list` in place of `REPLACE_WITH_ID`.

```sh
SNAPSHOT_TAG="api-reference-REPLACE_WITH_ID"   # the 64-character ID of the release
gh workflow run production.yml --ref main -f api_reference_snapshot="$SNAPSHOT_TAG"
```

### Recover a failed run

| Where it failed                         | What to do                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Before `record-active`                  | The marker is unchanged, but the website or R2 may already serve new files. Fix and rerun, or pin a snapshot             |
| In `record-active`                      | The write may have landed. Rerun the failed job, since recording is idempotent                                           |
| After `record-active`, in search sync   | Production serves the new snapshot. Run the search-only retry below                                                      |
| Waited behind a newer main revision     | Run the command the log prints. A paired Publish reruns the whole Publish run                                            |
| Publish reports a base mismatch         | Run Publish again for the same Effect commit. Never pin a paired snapshot                                                |
| Pinned run uploaded R2 channels, failed | R2 is ahead of the marker. Rerun it, or pin the active snapshot                                                          |
| Publish reports no recorded snapshot    | Bootstrap the marker                                                                                                     |
| `api-reference-link-verification`       | A generated page links to a missing page or fragment. The Worker was not uploaded, but an earlier R2 upload may have run |

## Search-only retry

A failed Mixedbread sync leaves the new deployment live with stale search.
The failing step and the summary print a retry command with the failed run's
revision and scope. Copy that command. Otherwise set `REVISION` and `SCOPE`
to the failed sync's values from its log. Never derive the revision from the
current `origin/main`, which would skip the check that main has not moved.

```sh
: "${REVISION:?Set REVISION to the failed sync's SHA}"
: "${SCOPE:?Set SCOPE to the failed sync's scope: markdown, api-reference or all}"
gh workflow run production.yml --ref main \
  -f search_only_revision="$REVISION" -f mixedbread_scope="$SCOPE"
```

The workflow checks only that the revision equals the current `origin/main`
SHA. It indexes the marker's snapshot, so it needs a marker, and rejects
`api_reference_snapshot` and `force_full_build`. `api-reference` and `all`
restore and compile that snapshot. The run builds, deploys and records nothing and skips the Astro cache. Setup
can still save the pnpm store, and `prepare-api` the compiled API cache. Once
main moves, push syncs only `markdown`, so reindex API pages with a manual
run and `mixedbread_scope=api-reference`.

## Summaries and caches

Step summaries come from production `deploy`, preview `deploy`, archive,
`prepare-api` and Publish `resolve-snapshot`, `publish-snapshot` and
`resolve-website-revision`. They print only validated tags, SHAs, numbers
and outcomes, and show anything else as `invalid`.

Production saves the Astro cache after a build, keyed by snapshot tag and
SHA, so a new snapshot renders cold and `force_full_build` discards it.
`prepare-api` saves the compiled API cache in production and archives. Setup
saves the pnpm store outside previews.

## Checks

The `api-reference-link-verification` Astro integration fails the website
build on a broken generated link, before Alchemy uploads the Worker. R2
channels upload earlier, so they may already be ahead. The API
renderer leaves it out, so production and archives run
`verify-api-reference-links.mjs` on `apps/web/dist-api` before R2 uploads.

`vp run lint:workflows`, also run by `check.yml`, runs actionlint, ShellCheck,
the invariant checker, `.github/scripts/*.test.mjs` and
`production-plan.test.sh`. `check-workflow-invariants.test.mjs` mutates the
real workflows to prove each rule rejects. The checker finds most jobs by
their steps. The `check.yml` gate jobs must keep IDs and names `check`/`Check`
and `test`/`Test`. The checker reads conditions
syntactically, so `github.event_name != 'pull_request_target' || x` fails
even where it would be safe.

## Performance baseline

The "before" numbers, measured on 2026-12-14 against main at `689d6a96`.

```sh
node .github/scripts/ci-metrics-hosted.mjs --runs 30 --logs 3   # read-only, needs gh auth
.github/scripts/ci-metrics-local.sh --repeat 3 --render          # deletes nothing outside temp dirs
```

Hosted median / p90 over the last 30 successful runs per job:

| Job                                      | Time        | Where it goes                                   |
| ---------------------------------------- | ----------- | ----------------------------------------------- |
| check / Check                            | 64s / 77s   | install 26s, `vp run check` 31s                 |
| check / Test                             | 40s / 49s   | install 26s, `vp test` 9s                       |
| preview deploy, snapshot restored (n=14) | 194s / 349s | Alchemy deploy 124s                             |
| preview deploy, generated API data (n=9) | 568s / 660s | generation 303s, Alchemy deploy 206s            |
| production deploy on push                | 149s / 364s | Alchemy deploy 55–77s when every page is reused |
| publish snapshot                         | 296s / 351s | generation 222s                                 |

Production's p90 comes from Astro cache misses. The three slowest pushes
reused 110 of 2021 pages. Locally, `vp run check` took 44.9s cold and 3.3s
warm, and a cold API renderer build 87.8s.
