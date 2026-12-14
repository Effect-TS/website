# GitHub Actions workflows

What each workflow does, who it trusts, and how to check a change to it.
`vp run lint:workflows` enforces the rules below; change this file in the same
pull request as any rule.

## Map

```mermaid
flowchart LR
  PR[pull_request] --> check["check.yml<br/>check, lint:workflows, test"]
  PUSH[push to main] --> check
  PRT[pull_request_target] --> preview["preview.yml<br/>authorize → deploy pr-N<br/>cleanup on close"]
  PUSH --> production["production.yml<br/>deploy --stage prod"]
  WD[workflow_dispatch] --> production
  RD["repository_dispatch<br/>from Effect-TS/effect"] --> publish["publish.yml<br/>resolve → publish snapshot"]
  WD --> publish
  publish -- workflow_call --> production
  WD --> archive["api-archive.yml<br/>historical render"]
  publish --> GHR[(GitHub release<br/>api-reference-ID)]
  GHR --> production & preview & archive
  production --> CF[(Cloudflare prod,<br/>Mixedbread, R2 when remote)]
  archive --> R2[(R2 bucket)]
  preview --> CFP[(Cloudflare pr-N)]
```

API reference snapshots connect everything. `publish.yml` creates a GitHub
release `api-reference-<id>` with the generated data, its SHA-256 and a
manifest. Every other workflow restores one, so only publishing runs the
generator against Effect source, unless a pull request changes the generator.

## Workflows

| Workflow          | Starts on                                       | Does                                                                                                            | Runs as                                                                      |
| ----------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `check.yml`       | pull request and push to main                   | `vp run check`, `vp run lint:workflows`, `vp test`                                                              | read-only token, no secrets                                                  |
| `preview.yml`     | `pull_request_target`                           | `authorize` picks `trusted`, `fork` or skip; `deploy` deploys stage `pr-N`; `cleanup` destroys it on close      | preview secrets; `fork` waits for a reviewer of the `fork` environment       |
| `production.yml`  | push to main, dispatch, call from `publish.yml` | checks the revision is `origin/main`, plans with `production-plan.sh`, deploys `--stage prod`, syncs Mixedbread | `Production` environment, group `production`, never cancelled                |
| `publish.yml`     | `repository_dispatch` from Effect, dispatch     | resolves the snapshot, publishes it if new, then calls `production.yml`                                         | group `publish-api-reference`; only `publish-snapshot` has `contents: write` |
| `api-archive.yml` | dispatch on main                                | renders an exact snapshot as a historical release and publishes it to R2                                        | `Production`, group `publish-api-reference`                                  |

Two composite actions hold the shared steps:

- `setup` installs pnpm, Node 26.4.0, Vite+ and dependencies
- `prepare-api` restores or generates API reference data for one `mode`
  (`preview`, `production`, `publish`, `archive`) and compiles it when needed

`production-plan.sh` decides what a production run compiles, renders, forces
and indexes. Remote API delivery stays off until `API_REFERENCE_REMOTE` and the
R2 secrets exist.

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
bash .github/scripts/production-plan.test.sh           # every production plan
```

`lint:workflows` also runs actionlint 1.7.12 and ShellCheck 0.11.0, pinned by
SHA-256 and cached in `~/.cache/website-ci`. Their config is
`.github/actionlint.yaml`.

`check-workflow-invariants.mjs` inlines local composite actions and finds jobs
by what their steps run, so renaming a job or file keeps it passing. It fails
when:

1. a workflow has no top-level `permissions`
2. a `pull_request` workflow reads a secret other than `GITHUB_TOKEN`
3. a job grants write access missing from `WRITE_PERMISSIONS`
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

The checker reads conditions syntactically, so
`github.event_name != 'pull_request_target' || x` fails.
`check-workflow-invariants.test.mjs` mutates the real workflows to prove each
pull request rule rejects.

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
