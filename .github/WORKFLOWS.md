# GitHub Actions workflows

What each workflow does, who it trusts, and how to check a change to it.
`vp run lint:workflows` enforces the rules below; change this file in the same
pull request as any rule.

## Map

```mermaid
flowchart LR
  PR[pull_request] --> check["check.yml<br/>check, lint:workflows, test"]
  PUSH[push to main] --> production["production.yml<br/>check → deploy --stage prod"]
  WD[workflow_dispatch] --> production
  production -- "workflow_call<br/>website_ref" --> check
  PRT[pull_request_target] --> preview["preview.yml<br/>authorize → deploy pr-N<br/>cleanup on close"]
  RD["repository_dispatch<br/>from Effect-TS/effect"] --> publish["publish.yml<br/>resolve → publish snapshot"]
  WD --> publish
  publish -- "workflow_call<br/>snapshot, base" --> production
  WD --> archive["api-archive.yml<br/>historical render"]
  publish --> GHR[(GitHub release<br/>api-reference-ID)]
  GHR --> production & preview & archive
  production -- "record-active" --> MARK[(active marker<br/>Production deployment)]
  MARK --> production & preview & publish
  production --> CF[(Cloudflare prod,<br/>Mixedbread, R2 when remote)]
  archive --> R2[(R2 bucket)]
  preview --> CFP[(Cloudflare pr-N)]
```

API reference snapshots connect everything. `publish.yml` creates a GitHub
release `api-reference-<id>` with the generated data, its SHA-256 and a
manifest. Every other workflow restores one, so only publishing runs the
generator against Effect source, unless a pull request changes the generator.
Production, previews and single-channel publishes use the **active** snapshot
(see below), not the newest release.

## Workflows

| Workflow          | Starts on                                          | Does                                                                                                                                                                       | Runs as                                                                                                                          |
| ----------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `check.yml`       | pull request, dispatch, call from `production.yml` | `vp run check`, `vp run lint:workflows`, `vp test`                                                                                                                         | `contents: read`, no secrets                                                                                                     |
| `preview.yml`     | `pull_request_target`                              | `authorize` picks `trusted`, `fork` or skip; `deploy` deploys stage `pr-N`; `cleanup` destroys it on close                                                                 | preview secrets; `fork` waits for a reviewer of the `fork` environment; `deploy` has `deployments: read`, `pull-requests: write` |
| `production.yml`  | push to main, dispatch, call from `publish.yml`    | gates on `check.yml`, checks the revision is `origin/main`, reads the active snapshot, plans, deploys `--stage prod`, verifies links, records the marker, syncs Mixedbread | `Production` environment, group `production`, never cancelled; `deploy` has `deployments: write`                                 |
| `publish.yml`     | `repository_dispatch` from Effect, dispatch        | resolves the snapshot and requires a marker, publishes it if new, then calls `production.yml`                                                                              | group `publish-api-reference`; `publish-snapshot` has `contents: write`, `deploy-production` grants `deployments: write`         |
| `api-archive.yml` | dispatch on main                                   | renders an exact snapshot as a historical release and publishes it to R2; never touches the marker or search                                                               | `Production`, group `publish-api-reference`                                                                                      |

`check.yml` is the deployment gate: pushes reach it only through
`production.yml`, which passes the exact `website_ref` it deploys and deploys
only when Check and Test pass, so main is checked once per push. Groups
`production` and `publish-api-reference` use `cancel-in-progress: false` with
`queue: max`: up to 100 runs wait in the order they joined instead of the
newest replacing the waiting one. A Publish run holds its group while its
`production.yml` call waits in the `production` queue.

A called workflow never gets more permissions than its caller job, so
`deploy-production` in `publish.yml` grants `deployments: write` for
production's `deploy` job.

Two composite actions hold the shared steps:

- `setup` installs pnpm, Node 26.4.0, Vite+ and dependencies
- `prepare-api` restores or generates API reference data for one `mode`
  (`preview`, `production`, `publish`, `archive`) and compiles it when needed

`production-plan.sh` decides what a production run restores, compiles,
renders, forces, records and indexes. Remote API delivery stays off until
`API_REFERENCE_REMOTE` and the R2 secrets exist.

## Active snapshot

The marker is a GitHub deployment in `Production` with task
`api-reference-active`. `snapshot active --allow-empty` reports its `source`:
`marker`, `latest` (releases but no marker yet, so the newest release) or
`none` (no releases).

- Production's `deploy` job reads it once, under the `production` lock, and
  restores that exact tag, or the pinned one. Only this job writes the marker,
  with `record-active` after the deploy and link verification and before
  Mixedbread sync
- It records on every pin (rollbacks included) and once to bootstrap when the
  source is `latest`. An unpinned push of the recorded snapshot writes nothing
- A pin always indexes API pages: scope `markdown` becomes `all`
- A single-channel Publish pairs with the active snapshot and passes it as
  `api_reference_base`. Production refuses the deploy if a rollback or another
  deploy changed the active snapshot since. It allows the case where the
  active snapshot is the pinned one, so a rerun after this run recorded its
  marker passes
- Publish refuses to create a new release while the source is `latest`, since
  that release would become active even if its deploy failed. It allows the
  first release (`none`) and re-deploying an existing one
- Archives never read or write the marker and never sync search

Bootstrap: run `gh workflow run production.yml --ref main` once. It deploys
the newest release and records it.

The first release ever has no previous snapshot to fall back to. If its
deploy fails before `record-active`, the source becomes `latest`, so
production and previews use that release until a verified deployment records
it, and Publish refuses new releases until then. Fix and rerun, or bootstrap
as above.

Recovery:

- A deploy that fails before `record-active` leaves the previous snapshot
  active. Fix and rerun, or pin a snapshot
- A failed `record-active` after a good deploy: the write may have landed
  before its read-back failed, so the marker can name either snapshot. Rerun
  the failed job, which redeploys and records the same snapshot. Recording is
  idempotent
- A run that recorded its marker and then failed (in Mixedbread sync, for
  example) already serves the new snapshot. Rerun the failed job; a paired
  run passes the base check because its own snapshot is active
- A run that waited behind a newer main revision fails before deploying. An
  ordinary pin prints the `gh workflow run` command to pin it again. A paired
  Publish run prints `gh run rerun` for the whole Publish run instead, so it
  pairs with the current active snapshot; do not pin a paired snapshot
  directly
- A pinned run that published R2 channels then failed leaves R2 ahead of the
  marker. Rerun it, or pin the active snapshot
- A base mismatch: run Publish again for the same Effect commit, which pairs
  with the current active snapshot

## Trust decisions

`preview.yml` always runs main's copy of itself. Before any pull request code
runs, the `deploy` job checks out `github.workflow_sha` into `.preview-trusted`
and calls `runVerify` from `preview-authorization.mjs`. That re-reads the live
pull request: still open, still on main, same head commit, and either an
approval of this run (`fork`) or an author who still has write access
(`trusted`). Only then does it check out `pull_request.head.sha` without Git
credentials.

Approving a fork run trusts its whole diff with the preview secrets, local
actions and `alchemy.run.ts` included. A new push cancels the run and needs a
new approval.

`pull_request_target` runs share main's cache scope, and production restores
from it. So previews never save a cache:

- every `actions/cache/save` step, and any `actions/cache` step (its post step
  saves), has `github.event_name != 'pull_request_target' &&` as a top-level
  clause of its condition, or of an enclosing step's
- `setup-node` turns off `cache` and `package-manager-cache` with the same clause

## Checks

```sh
vp run lint:workflows                                  # everything below, also run by check.yml
node .github/scripts/check-workflow-invariants.mjs     # invariants only
node --test ".github/scripts/*.test.mjs"               # authorization and invariant mutation tests
bash .github/scripts/production-plan.test.sh           # every production plan, active source and base
```

`lint:workflows` also runs actionlint 1.7.12 and ShellCheck 0.11.0, pinned by
SHA-256 and cached in `~/.cache/website-ci`. Their config is
`.github/actionlint.yaml`.

`check-workflow-invariants.mjs` inlines local composite actions and finds jobs
by what their steps run, so renaming a job or file keeps it passing. It fails
when:

1. a workflow has no top-level `permissions`
2. a `pull_request` workflow reads a secret other than `GITHUB_TOKEN`
3. a job grants write access missing from `WRITE_PERMISSIONS` (only
   `contents` for `publish-snapshot`, `pull-requests` for preview `deploy`, and
   `deployments` for production `deploy` and its `deploy-production` caller)
4. a composite `run` step has no `shell`
5. anything a pull request can start deploys prod, publishes the API reference
   or reads R2 settings
6. a prod deploy runs outside `Production`, outside group `production` with
   `cancel-in-progress: false`, or before an `origin/main` check
7. a snapshot publishes outside `publish-api-reference`, or rendered pages
   publish outside `Production` and main
8. a `pull_request_target` job lacks a cancelling per-PR group, checks out
   anything but the event's head SHA, keeps Git credentials, skips the trusted
   `runVerify` step, or can save a cache as described above
9. a prod deploy does not need a `check.yml` job checking the same revision,
   or can run after it fails
10. a job writes the repository or publishes a snapshot off main
11. a `production.yml` call after skippable jobs lacks `!cancelled()` and a
    success check on each need
12. group `production` or `publish-api-reference` lacks
    `cancel-in-progress: false` and `queue: max`
13. `check.yml` runs on push, can cancel a deployment's call, or its Check and
    Test jobs can pass without checking out `website_ref` and running their
    command
14. `record-active` or `mixedbread sync` runs outside the prod deploy job, the
    marker is recorded before the deploy and link verification, search syncs
    before it, or the record step has `continue-on-error`

The checker reads conditions syntactically, so
`github.event_name != 'pull_request_target' || x` fails.
`check-workflow-invariants.test.mjs` mutates the real workflows to prove the
rules reject.

## Performance baseline

Collected on 2026-12-14 against the workflows on main at `689d6a96`, before
the current refactor, so treat them as the "before" numbers. Reproduce with:

```sh
node .github/scripts/ci-metrics-hosted.mjs --runs 30 [--logs 3]   # read-only, needs gh auth
.github/scripts/ci-metrics-local.sh --repeat 3 [--render]          # deletes nothing outside temp dirs
```

Hosted, last 30 successful runs per job (median / p90):

| Job                                      | Time        | Where it goes                                   |
| ---------------------------------------- | ----------- | ----------------------------------------------- |
| check / Check                            | 64s / 77s   | install 26s, `vp run check` 31s                 |
| check / Test                             | 40s / 49s   | install 26s, `vp test` 9s                       |
| preview deploy, snapshot restored (n=14) | 194s / 349s | Alchemy deploy 124s                             |
| preview deploy, generated API data (n=9) | 568s / 660s | generation 303s, Alchemy deploy 206s            |
| production deploy on push                | 149s / 364s | Alchemy deploy 55–77s when every page is reused |
| publish snapshot                         | 296s / 351s | generation 222s                                 |

Production's p90 is Astro cache misses: the three slowest pushes reused 110 of
2021 pages. Installs take 26–43s in every job. Composite step times come from
log timestamps, so they are approximate. `api-archive.yml` and remote delivery
had never run, so they have no numbers.

Local, Linux x86_64 with 4 CPUs and Node 24 (CI uses 26.4.0), another agent
running tests at the same time. Cold is the first run, warm the median of 3:

| Step                                         | Cold  | Warm  |
| -------------------------------------------- | ----- | ----- |
| `vp run check --no-cache`                    | 44.9s | 3.3s  |
| `vp test`                                    | 16.2s | 15.9s |
| API reference compile, cold / previous store | 26.3s | 1.8s  |
| API renderer build, cold / nothing changed   | 87.8s | 9.0s  |
| Verify API reference links, 1470 pages       | 7.7s  |       |

CI pays the cold `check` time. The cold renderer build moved its cache aside;
the current script keeps the cache, so it is cold only when none exists. The
website build needs `alchemy deploy`, so it cannot be timed locally.
