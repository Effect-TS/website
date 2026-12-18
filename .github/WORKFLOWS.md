# GitHub Actions workflows

What each workflow does, who it trusts and how to recover a failed run. The
security and production rules live in
`.github/scripts/check-workflow-invariants.mjs`. Update this guide in the same
pull request as a rule change.

## Map

```mermaid
flowchart LR
  PR[pull_request] --> check["check.yml<br/>Check, Test"]
  PRT[pull_request_target] --> preview["preview.yml<br/>authorize, deploy pr-N"]
  PUSH[push to main] --> production["production.yml<br/>check, plan, deploy prod"]
  RD[Effect dispatch] --> publish["publish.yml<br/>resolve, publish release"]
  WD[manual dispatch] --> check & production & publish & archive["api-archive.yml<br/>historical JSON"]
  production -- "website_ref" --> check
  publish -- "website_ref, snapshot, base" --> production
  publish -- "dispatch, if_absent" --> archive
  publish --> REL[(GitHub release<br/>api-reference-ID)]
  REL --> production & preview & archive
  production -- "record-active" --> MARK[(active marker)]
  MARK --> production & preview & publish
```

`publish.yml` checks out live `main` once in `resolve-snapshot` and pins that
commit through generation, packaging and deployment. When the target snapshot is
not yet published, it generates API reference data from Effect source and
publishes a release `api-reference-ID`. Production, previews and archives
restore a release, and Check restores none. A preview regenerates whenever its
generator digest differs from the active snapshot's, whether or not the pull
request touched the generator. Otherwise production and previews use the active
snapshot.

| Workflow          | Starts on                                          | Does                                                                                                               |
| ----------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `check.yml`       | pull request, manual dispatch, `production.yml`    | `vp run check`, `vp test` and `vp run lint:workflows`                                                              |
| `preview.yml`     | `pull_request_target`                              | authorizes, deploys stage `pr-N` and destroys it when the PR closes                                                |
| `production.yml`  | push to main, manual dispatch, `publish.yml`       | gates on `check.yml`, plans, deploys `--stage prod`, records, syncs search                                         |
| `publish.yml`     | `repository_dispatch` from Effect, manual dispatch | pins one live main commit, resolves and publishes a snapshot, calls `production.yml`, dispatches `api-archive.yml` |
| `api-archive.yml` | manual dispatch on main, including from Publish    | exports one snapshot as historical release JSON and publishes it to R2                                             |

Production and archive runs use the `Production` environment. Groups
`production`, `publish-api-reference` and `api-archive` queue up to 100 runs in
order.

## Configure GitHub from a Mac

Run [the GitHub stack](../stacks/github.ts) manually from the repository root.
Enable SDK integration in the 1Password desktop app under Developer settings.
Use the Alchemy profile with Cloudflare and GitHub administration access.
Add 1Password once, choosing desktop authentication and the account containing
the `Effect Website` vault.

```sh
pnpm install --frozen-lockfile
vp exec alchemy profile list
vp exec alchemy profile edit --profile admin --config stacks/github.ts --add 1Password
vp exec alchemy plan stacks/github.ts --profile admin --stage prod
```

If Alchemy prompts to upgrade the shared Cloudflare state store, decline until
the website and preview deployments are ready for the same version. Even a
plan can prompt for this change. Review the plan for `EffectWebsiteGitHub/prod`
before running `vp exec alchemy deploy stacks/github.ts --profile admin --stage prod`.

This updates the CI token, repository secrets and public PostHog variables.
The website's production deployment creates the R2 bucket. Provision the
bucket-specific publishing credentials separately once it exists.

## Permissions and trust

Every workflow sets top-level `permissions`. The invariant checker allows only
five write grants.

- `publish.yml` `publish-snapshot` gets `contents: write` for the release
- `preview.yml` `deploy` gets `pull-requests: write` for the PR comment
- `production.yml` `deploy` gets `deployments: write` for the marker
- `publish.yml` `deploy-production` gets `deployments: write` for the call,
  since a called workflow gets at most its caller's grants
- `publish.yml` `dispatch-archive` gets `actions: write` to start
  `api-archive.yml` with `github.token`

`check.yml` reads contents and sees no secrets. `preview.yml` always runs
main's copy. Its `deploy` job runs `runVerify` from the trusted checkout
first, which re-reads the pull request and requires it open, based on main
and at the same head. `trusted` runs require a same-repository pull request
from an author with write access or from the Janitor app, matched by its
immutable user ID rather than its login. `fork` runs need a reviewer's
approval on the `fork` environment, which trusts the whole diff with the
preview secrets. A new push cancels the run. Previews never save a cache,
because `pull_request_target` shares main's cache scope.

## Active snapshot

The marker is a GitHub deployment in `Production` with task
`api-reference-active`. With no marker, the source is `latest` for the newest
release or `none` when no releases exist yet.

Production's `deploy` job reads the marker once under the `production` lock.
Only that job writes it with `record-active`, after the deploy step succeeds
and before the Mixedbread sync. `record-active` validates the deployment
creation response directly without rereading the marker list. Pins and
rollbacks always record. An unpinned push of the recorded snapshot writes
nothing.

While the source is `latest`, `snapshot prepare` refuses new releases so
Publish cannot shift production before a marker exists. Bootstrap the first
marker once on `main`. With no marker and no release (`none`), Publish
publishes the first release without a base check and the production run it
calls records the first marker.

```sh
gh workflow run production.yml --ref main
```

To roll back to an existing published snapshot, run `production.yml` manually
with `api_reference_snapshot` set to that tag, which deploys, records and
indexes it. Do not roll back an existing snapshot by running `publish.yml`
manually with two SHAs. Copy the snapshot ID from `gh release list` in place
of `REPLACE_WITH_ID`.

```sh
SNAPSHOT_TAG="api-reference-REPLACE_WITH_ID"   # the 64-character ID of the release
gh workflow run production.yml --ref main -f api_reference_snapshot="$SNAPSHOT_TAG"
```

### Recover a failed run

| Where it failed                         | What to do                                                                                                                              |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Before `record-active`                  | The marker is unchanged, but the website or R2 may already serve new files. Fix and rerun, or pin a snapshot                            |
| In `record-active`                      | The write may have landed. Rerun the failed job, since recording is idempotent                                                          |
| After `record-active`, in search sync   | Production serves the new snapshot. Run the search-only retry below. A Publish run still archives                                       |
| Waited behind a newer main revision     | Run the command the log prints. A paired Publish reruns the whole Publish run                                                           |
| Publish reports a base mismatch         | Run Publish again for the same Effect commit. Never pin a paired snapshot                                                               |
| Pinned run uploaded R2 channels, failed | R2 is ahead of the marker. Rerun it, or pin the active snapshot                                                                         |
| Publish reports no recorded snapshot    | Bootstrap the marker                                                                                                                    |
| `api-reference-link-verification`       | A generated page has an unresolved `module:` reference or links to a missing page or fragment. Nothing was uploaded to R2 or the Worker |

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
restore and compile that snapshot. The run builds, deploys and records nothing
and skips the Astro cache. Setup can still save the pnpm store, and
`prepare-api` the compiled API cache. Once main moves, push syncs only
`markdown`, so reindex API pages with a manual run and
`mixedbread_scope=api-reference`.

## Archive publication

`api-archive.yml` takes a snapshot tag and the exact Effect release it
contains. It checks out without persisted credentials and validates `release`
against `@website/domain/ReleaseVersion` and `replace_dataset` against the
dataset ID format before the slow prepare step. It also refuses `if_absent`
together with `replace_dataset`. It then restores and compiles
the snapshot and runs

1. `export-api-archive.ts`, which writes the release as plain JSON to a
   temporary directory
2. `verify-api-archive.ts`, which checks the export against the release
3. `check-api-archive.mjs`, which serves the export with local Astro dev and
   loads the release index, `effect`, `effect/Option` and the largest module
   in Chromium at 390px and 1300px. It fails on failed requests, horizontal
   overflow, a broken release picker, unstyled code or a copy button that
   copies the wrong text, and on links that do not lead from the index to
   `effect/Option`. It stops the dev server on every exit
4. `api-reference publish-archive`, which uploads gzip objects and writes the
   release pointer last

`prepare-api` reads the snapshot release with `github.token`. Only the publish
step receives the R2 credentials, and the invariant checker enforces it. The
publish step needs no GitHub token, since it checks the public Effect release
tag with `git ls-remote`. A rerun of the same release and dataset is a no-op.
To repair a published release, set `replace_dataset` to the archive dataset ID
it serves now. Publishing refuses unless the release pointer still names that
ID. See [JSON archives](../packages/api-reference/JSON-ARCHIVES.md).

A manual run leaves `if_absent` off, so it fails when the release already
serves a different dataset. With `if_absent`, any valid pointer, including one
another run writes first, makes publishing a no-op. A malformed pointer still
fails.

### Automatic archives

Publish's `dispatch-archive` job runs once `deploy-production` finishes,
whether it succeeded or failed. Production can fail after it records the
marker, for example in the search sync, and a failed reusable workflow passes
no outputs on, so the marker decides. The job checks out the pinned website
revision without persisted credentials and runs
`api-reference snapshot archive-targets` with `deployments: read` and
`contents: read`. The command

1. requires the newest active marker to name exactly this run's snapshot and
   website revision. After a failed production call that no marker records
   at all, it prints `recorded=false` and nothing is archived, since
   production never served this snapshot. Otherwise a mismatch fails the
   command, so archives a recorded snapshot owes are never skipped silently
2. takes the newest older marker that names a different snapshot as the one
   production served before. Every marker down to it must be well formed. A
   rerun that recorded the same snapshot again adds no change
3. reads both published manifests and picks each channel whose revision or
   release changed. A channel at the same revision is unchanged even when the
   older manifest, published before releases were recorded, names no release.
   A `repository_dispatch` considers only its event channel, a manual run both
4. prints `recorded`, `previous`, `v3` and `v4`. Each release must be an exact
   version of its channel and differ from the one production now serves

A manual Publish that moves a channel back to an older Effect commit is a
rollback, and the release it moves away from is archived like any other. That
is on purpose. Readers who linked the newer release keep a page, under its
archive URL, once production stops serving it.

The job then starts `api-archive.yml` on `main` once per release with
`if_absent=true`, using `github.token` with `actions: write`. Bash passes only
those three validated outputs on and parses no JSON. The job sees no secret.
The archive run gets the R2 credentials in its publish step alone.

Archives queue in `api-archive`, apart from Publish and production, so they
never delay a deploy or the search sync. A failed dispatch-archive job marks
the Publish run failed, but production already serves the new snapshot. Its
summary prints the retry command for each release. Re-running the job is
safe, since `if_absent` makes a repeated archive a no-op. A failed archive run
shows on its own, and its retry command is in the Publish summary. Never run
`publish.yml` again to retry an archive.

#### Recover archives

| What happened                                       | What to do                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production failed in search sync                    | Archives were dispatched anyway. Run the search-only retry for search alone. It never archives and needs not to                                   |
| Production failed before recording                  | Nothing was archived. Re-run the failed jobs of the Publish run. Once production records, `dispatch-archive` runs again and archives              |
| Production failed, then you pinned it by hand       | `production.yml` never archives. Re-run `dispatch-archive` while the marker still names that snapshot and revision, or archive each release below |
| `dispatch-archive` failed or could not start a run  | Re-run the job, or run the retry command in its summary                                                                                           |
| An `api-archive.yml` run failed                     | Fix the cause and run the retry command from the Publish summary. `if_absent` keeps a release another run archived meanwhile                      |
| Another deployment recorded a marker before archive | `archive-targets` fails, since the newest marker no longer names this run. Archive each replaced release by hand                                  |

To archive by hand, take the snapshot production served before from
`gh api 'repos/OWNER/REPO/deployments?task=api-reference-active&environment=Production'`, read
each changed channel's release from its `manifest.json`, and run

```sh
gh workflow run api-archive.yml --ref main \
  -f snapshot="$PREVIOUS" -f release="$RELEASE" -f if_absent=true
```

Run the browser check locally against an export. It needs Chromium from
`vp exec playwright install --only-shell chromium`. The OS picks a free port
for the dev server.

```sh
API_REFERENCE_OUTPUT=/absolute/export/dir API_REFERENCE_RELEASE=4.2.0 \
  node apps/web/scripts/check-api-archive.mjs
```

## Summaries and caches

Step summaries in `$GITHUB_STEP_SUMMARY` cover only `prepare-api` compile stats
and preview source decisions, production `deploy` mode, snapshot tag and
search-only retry commands, and the archives Publish started with their retry
commands. `api-archive.yml` adds none. Each
line prints only validated tags, SHAs, numbers or fixed text, showing an
unexpected tag as `invalid`.

Production saves the Astro cache after a build, keyed by snapshot tag and
commit SHA, so a new snapshot renders cold and `force_full_build` discards it.
Non-forced deploys skip saving when the current revision's cache already hit.

The production Worker does not share its edge cache across versions, so each
new version starts cold. Archived API pages rendered from JSON stay cached for
up to a day within a version, while legacy HTML archive pages and
`releases.json` cache for a minute. A deploy with unchanged code reuses the
live version and keeps that cache. After repairing a published JSON release in
place, run Production Deployment with `force_full_build`, which uploads a new
version, or wait a day. See
[JSON archives](../packages/api-reference/JSON-ARCHIVES.md#serve-a-repair).

`API_REFERENCE_JSON_ARCHIVES`, a Production environment variable, turns on
JSON archive rendering when set to `true`. Turning it off makes releases
published only as JSON return `404`.

`prepare-api` saves the compiled API cache in production and archives when it
was not an exact hit. Setup saves the pnpm store outside previews.

## Checks

The `api-reference-link-verification` Astro integration in
`apps/web/src/features/api-reference/link-verification.ts` fails a build on
unresolved `module:` references or broken generated API links. The same
TypeScript hook verifies local website builds before Alchemy uploads the
Worker, and verifies standalone `api-renderer` builds before `prepareRender`
writes render manifests and before R2 uploads. Remote metadata-only Worker
builds with `API_REFERENCE_REMOTE=true` skip the hook because they render no
API pages.

`vp run lint:workflows`, also run by `check.yml`, runs actionlint, ShellCheck,
the workflow invariant checker and the workflow script tests. The invariant
checker enforces security and production boundaries, including keeping required
gate job IDs `check` and `test` in `check.yml`.

## Performance baseline

Historical baseline measured on 2026-12-14 against main at `689d6a96`, showing
hosted median and p90 over 30 successful runs per job.

| Job                                      | Time        | Where it goes                                      |
| ---------------------------------------- | ----------- | -------------------------------------------------- |
| check / Check                            | 64s / 77s   | install 26s, `vp run check` 31s                    |
| check / Test                             | 40s / 49s   | install 26s, `vp test` 9s                          |
| preview deploy, snapshot restored (n=14) | 194s / 349s | Alchemy deploy 124s                                |
| preview deploy, generated API data (n=9) | 568s / 660s | generation 303s, Alchemy deploy 206s               |
| production deploy on push                | 149s / 364s | Alchemy deploy 55 to 77s when every page is reused |
| publish snapshot                         | 296s / 351s | generation 222s                                    |

Production's p90 came from Astro cache misses. The three slowest pushes reused
110 of 2021 pages. Locally, `vp run check` took 44.9s cold and 3.3s warm, and
a cold API renderer build took 87.8s.
