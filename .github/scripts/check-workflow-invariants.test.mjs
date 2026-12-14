// Run with: node --test ".github/scripts/*.test.mjs"
//
// Each case copies this repository's .github directory, applies one unsafe
// edit and expects check-workflow-invariants.mjs to reject it.
//
// node:test runs registered suites and tests itself, so `void` marks the
// promises describe and test return as intentionally unawaited.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const checker = path.join(here, "check-workflow-invariants.mjs")
const source = path.resolve(here, "..")
const scratch = mkdtempSync(path.join(tmpdir(), "workflow-invariants-"))
after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

const PREVIEW = ".github/workflows/preview.yml"
const PREPARE_API = ".github/actions/prepare-api/action.yml"
const SETUP = ".github/actions/setup/action.yml"
const CHECK = ".github/workflows/check.yml"
const PRODUCTION = ".github/workflows/production.yml"
const PUBLISH = ".github/workflows/publish.yml"
const ARCHIVE = ".github/workflows/api-archive.yml"

let count = 0
// Copies .github, replaces each `from` (which must occur exactly once) with
// `to`, and runs the checker on the copy.
const check = (edits = []) => {
  const root = path.join(scratch, String(count++))
  cpSync(source, path.join(root, ".github"), { recursive: true })
  for (const { file, from, to } of edits) {
    const target = path.join(root, file)
    const content = readFileSync(target, "utf8")
    assert.equal(
      content.split(from).length,
      2,
      `${file} must contain ${JSON.stringify(from)} once`,
    )
    writeFileSync(target, content.replace(from, to))
  }
  const result = spawnSync(process.execPath, [checker, root], {
    encoding: "utf8",
  })
  return { status: result.status, output: result.stdout + result.stderr }
}

const rejects = (edits, pattern) => {
  const { status, output } = check(edits)
  assert.equal(status, 1, output)
  assert.match(output, pattern)
}

const SAVE_CONDITION = `github.event_name != 'pull_request_target' &&
        (inputs.mode == 'production' || inputs.mode == 'archive') &&`

void describe("check-workflow-invariants", () => {
  void test("accepts the current workflows", () => {
    const { status, output } = check()
    assert.equal(status, 0, output)
  })

  void describe("cache saves under pull_request_target", () => {
    void test("rejects a save whose exclusion is only one side of ||", () => {
      rejects(
        [
          {
            file: PREPARE_API,
            from: SAVE_CONDITION,
            to: `github.event_name != 'pull_request_target' ||
        (inputs.mode == 'production' || inputs.mode == 'archive') &&`,
          },
        ],
        /Save compiled API reference saves a cache in main's scope/,
      )
    })

    void test("rejects a save that relies on the mode input alone", () => {
      rejects(
        [
          {
            file: PREPARE_API,
            from: SAVE_CONDITION,
            to: "(inputs.mode == 'production' || inputs.mode == 'archive') &&",
          },
        ],
        /Save compiled API reference saves a cache/,
      )
    })

    void test("rejects an exclusion nested inside parentheses with ||", () => {
      rejects(
        [
          {
            file: PREPARE_API,
            from: SAVE_CONDITION,
            to: `(github.event_name != 'pull_request_target' || inputs.mode == 'preview') &&
        (inputs.mode == 'production' || inputs.mode == 'archive') &&`,
          },
        ],
        /saves a cache/,
      )
    })

    void test("rejects a restore that became actions/cache, which saves in a post step", () => {
      rejects(
        [
          {
            file: PREVIEW,
            from: "uses: actions/cache/restore@v5",
            to: "uses: actions/cache@v5",
          },
        ],
        /Restore Astro incremental build cache saves a cache/,
      )
    })

    void test("rejects a setup-node pnpm cache", () => {
      rejects(
        [
          {
            file: SETUP,
            from: "cache: ${{ env.NSC_CONTAINER_REGISTRY == '' && github.event_name != 'pull_request_target' && 'pnpm' || '' }}",
            to: "cache: pnpm",
          },
        ],
        /Install node can save a package cache/,
      )
    })

    void test("rejects setup-node's package manager cache left on", () => {
      rejects(
        [
          {
            file: SETUP,
            from: "package-manager-cache: ${{ env.NSC_CONTAINER_REGISTRY == '' && github.event_name != 'pull_request_target' }}",
            to: "package-manager-cache: ${{ env.NSC_CONTAINER_REGISTRY == '' }}",
          },
        ],
        /Install node can save a package cache/,
      )
    })
  })

  void describe("pull request checkout", () => {
    const VERIFY =
      "await runVerify({ github, context, core, mode: process.env.MODE })"

    void test("rejects a checkout with no verification step", () => {
      rejects(
        [{ file: PREVIEW, from: VERIFY, to: "core.info('skipped')" }],
        /jobs\.deploy: checks out pull request code without first running runVerify/,
      )
    })

    void test("rejects verification loaded from the pull request's workspace", () => {
      rejects(
        [
          {
            file: PREVIEW,
            from: "const { runVerify } = await import(`${process.env.GITHUB_WORKSPACE}/.preview-trusted/.github/scripts/preview-authorization.mjs`)",
            to: "const { runVerify } = await import(`${process.env.GITHUB_WORKSPACE}/.github/scripts/preview-authorization.mjs`)",
          },
        ],
        /without first running runVerify/,
      )
    })

    void test("rejects verification that may be skipped", () => {
      rejects(
        [
          {
            file: PREVIEW,
            from: "        id: verify\n",
            to: "        id: verify\n        continue-on-error: true\n",
          },
        ],
        /without first running runVerify/,
      )
    })

    void test("rejects the live head ref instead of the approved SHA", () => {
      rejects(
        [
          {
            file: PREVIEW,
            from: "ref: ${{ github.event.pull_request.head.sha }}",
            to: "ref: ${{ github.event.pull_request.head.ref }}",
          },
        ],
        /checks out \$\{\{ github\.event\.pull_request\.head\.ref \}\}/,
      )
    })

    void test("rejects persisted Git credentials", () => {
      rejects(
        [
          {
            file: PREVIEW,
            from: "          fetch-depth: 0\n          persist-credentials: false",
            to: "          fetch-depth: 0\n          persist-credentials: true",
          },
        ],
        /without persist-credentials: false/,
      )
    })
  })

  void describe("deployment gate", () => {
    void test("rejects a deploy that does not need the checks", () => {
      rejects(
        [{ file: PRODUCTION, from: "    needs: check\n", to: "" }],
        /without needing a job that calls \.\/\.github\/workflows\/check\.yml/,
      )
    })

    void test("rejects a deploy that can run after failed checks", () => {
      rejects(
        [
          {
            file: PRODUCTION,
            from: "    needs: check\n",
            to: "    needs: check\n    if: always()\n",
          },
        ],
        /can deploy after failed checks/,
      )
    })

    void test("rejects checks on a different revision than the deploy", () => {
      rejects(
        [
          {
            file: PRODUCTION,
            from: "      website_ref: ${{ inputs.website_ref || github.sha }}",
            to: "      website_ref: ${{ github.sha }}",
          },
        ],
        /pass the same expression as website_ref/,
      )
    })

    void test("rejects a check job that ignores the given revision", () => {
      rejects(
        [
          {
            file: CHECK,
            from: "      - run: vp test",
            to: "      - run: vp test\n      - uses: actions/checkout@v6",
          },
        ],
        /jobs\.test: checks out something other than inputs\.website_ref/,
      )
    })

    void describe("Check and Test jobs", () => {
      const TEST_JOB = "  test:\n    name: Test\n"
      const TEST_CHECKOUT = `${TEST_JOB}    runs-on: namespace-profile-linux-default
    permissions:
      contents: read
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v6
`
      /** @type {Array<[string, { from: string, to: string }, RegExp]>} */
      const cases = [
        [
          "a removed Test job",
          {
            from: TEST_JOB,
            to: "  other:\n    name: Other\n",
          },
          /jobs\.test: must be the Test job that runs `vp test`/,
        ],
        [
          "a no-op Check job",
          {
            from: "      - run: vp run check",
            to: "      - run: echo skipped",
          },
          /jobs\.check: must check out .* and then run exactly `vp run check`/,
        ],
        [
          "a test command that cannot fail",
          { from: "      - run: vp test", to: "      - run: vp test || true" },
          /jobs\.test: must check out .* and then run exactly `vp test`/,
        ],
        [
          "a conditional test command",
          {
            from: "      - run: vp test",
            to: "      - if: false\n        run: vp test",
          },
          /jobs\.test: must check out .* and then run exactly `vp test`/,
        ],
        [
          "a conditional checkout",
          { from: TEST_CHECKOUT, to: `${TEST_CHECKOUT}        if: false\n` },
          /jobs\.test: must check out .* and then run exactly `vp test`/,
        ],
        [
          "a test command before the checkout",
          {
            from: TEST_CHECKOUT,
            to: `${TEST_CHECKOUT.replace("      - uses: actions/checkout@v6\n", "")}      - run: vp test\n      - uses: actions/checkout@v6\n`,
          },
          /jobs\.test: must check out .* and then run exactly `vp test`/,
        ],
        [
          "a skippable Test job",
          { from: TEST_JOB, to: `${TEST_JOB}    if: false\n` },
          /jobs\.test: has an if:/,
        ],
        [
          "a Check job that may fail",
          {
            from: "    name: Check\n",
            to: "    name: Check\n    continue-on-error: true\n",
          },
          /jobs\.check: sets continue-on-error/,
        ],
        [
          "a test step that may fail",
          {
            from: "      - run: vp test",
            to: "      - continue-on-error: true\n        run: vp test",
          },
          /jobs\.test: sets continue-on-error/,
        ],
      ]
      for (const [name, edit, pattern] of cases) {
        void test(`rejects ${name}`, () => {
          rejects([{ file: CHECK, ...edit }], pattern)
        })
      }
    })

    void test("rejects checks that also run on push to main", () => {
      rejects(
        [
          {
            file: CHECK,
            from: "  pull_request:\n",
            to: "  push:\n    branches: [main]\n  pull_request:\n",
          },
        ],
        /main is checked twice/,
      )
    })

    void test("rejects checks that cancel a deployment's call", () => {
      rejects(
        [
          {
            file: CHECK,
            from: "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
            to: "  cancel-in-progress: true",
          },
        ],
        /cancel only pull_request runs/,
      )
    })
  })

  void describe("publish", () => {
    void test("rejects a deploy call that follows a skipped publish only through always()", () => {
      rejects(
        [
          {
            file: PUBLISH,
            from: "      !cancelled() &&\n      needs.resolve-snapshot.result == 'success' &&\n      needs.resolve-website-revision.result == 'success'\n    permissions:",
            to: "      always() &&\n      needs.resolve-snapshot.result == 'success' &&\n      needs.resolve-website-revision.result == 'success'\n    permissions:",
          },
        ],
        /jobs\.deploy-production: calls production\.yml without `!cancelled\(\) &&`/,
      )
    })

    void test("rejects a deploy call with no condition after a skippable job", () => {
      rejects(
        [
          {
            file: PUBLISH,
            from: "    if: >-\n      !cancelled() &&\n      needs.resolve-snapshot.result == 'success' &&\n      needs.resolve-website-revision.result == 'success'\n",
            to: "",
          },
        ],
        /jobs\.deploy-production: calls production\.yml without/,
      )
    })

    void test("rejects a snapshot publish from any branch", () => {
      rejects(
        [
          {
            file: PUBLISH,
            from: "    if: github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n    permissions:",
            to: "    runs-on: ubuntu-latest\n    permissions:",
          },
          {
            file: PUBLISH,
            from: "if: github.ref == 'refs/heads/main' && needs.",
            to: "if: needs.",
          },
        ],
        /jobs\.publish-snapshot: writes the repository without/,
      )
    })
  })

  void describe("active snapshot marker", () => {
    const RECORD = "      - name: Record active API reference snapshot\n"
    const ARCHIVE_PUBLISH = '--version "v${API_REFERENCE_RELEASE%%.*}"'

    for (const [name, command] of [
      [
        "a marker write",
        "vp exec api-reference snapshot record-active --repository r --tag t --website-revision w",
      ],
      ["a search sync", "vp exec mixedbread sync --scope all --sha w"],
    ]) {
      void test(`rejects ${name} outside the prod deploy job`, () => {
        rejects(
          [
            {
              file: ARCHIVE,
              from: ARCHIVE_PUBLISH,
              to: `${ARCHIVE_PUBLISH}\n          ${command}`,
            },
          ],
          /jobs\.archive: records the active snapshot or synchronizes search outside the prod deploy job/,
        )
      })
    }

    const RECORD_IF =
      "if: steps.plan.outputs.record_active == 'true' && steps.deploy.outcome == 'success'"
    for (const { name, to } of [
      {
        name: "that does not require a successful deploy",
        to: "if: steps.plan.outputs.record_active == 'true'",
      },
      {
        name: "after a failed deploy",
        to: `if: always() && steps.plan.outputs.record_active == 'true' && steps.deploy.outcome == 'success'`,
      },
      {
        name: "where the deploy outcome is only one side of ||",
        to: "if: steps.plan.outputs.record_active == 'true' || steps.deploy.outcome == 'success'",
      },
    ]) {
      void test(`rejects a marker write ${name}`, () => {
        rejects(
          [{ file: PRODUCTION, from: RECORD_IF, to }],
          /records the active snapshot without a top-level `steps\.<deploy id>\.outcome == 'success'`/,
        )
      })
    }

    void test("rejects a marker write before the deploy", () => {
      rejects(
        [
          {
            file: PRODUCTION,
            from: "      - name: Write public build inputs\n",
            to: `${RECORD}        if: steps.deploy.outcome == 'success'\n        run: vp exec api-reference snapshot record-active --tag t\n      - name: Write public build inputs\n`,
          },
        ],
        /records the active snapshot without a top-level/,
      )
    })

    void test("rejects a search sync before the marker write", () => {
      rejects(
        [
          {
            file: PRODUCTION,
            from: RECORD,
            to: `      - run: vp exec mixedbread sync --scope all\n${RECORD}`,
          },
        ],
        /synchronizes search before recording the active snapshot/,
      )
    })

    void test("rejects a marker write that may fail silently", () => {
      rejects(
        [
          {
            file: PRODUCTION,
            from: RECORD,
            to: `${RECORD}        continue-on-error: true\n`,
          },
        ],
        /records the active snapshot with continue-on-error/,
      )
    })

    void test("rejects an unlisted deployments: write", () => {
      rejects(
        [
          {
            file: PREVIEW,
            from: "      deployments: read\n",
            to: "      deployments: write\n",
          },
        ],
        /jobs\.deploy: grants deployments: write/,
      )
    })
  })

  void describe("queued concurrency", () => {
    for (const [file, from] of [
      [PRODUCTION, "      queue: max\n"],
      [PUBLISH, "  queue: max\n"],
      [ARCHIVE, "  queue: max\n"],
    ]) {
      void test(`rejects ${path.basename(file)} replacing a waiting run`, () => {
        rejects(
          [{ file, from, to: "" }],
          /needs cancel-in-progress: false and queue: max/,
        )
      })
    }
  })

  void test("rejects a preview run a new push does not cancel", () => {
    rejects(
      [
        {
          file: PREVIEW,
          from: "  cancel-in-progress: true",
          to: "  cancel-in-progress: false",
        },
      ],
      /per-PR concurrency group/,
    )
  })

  void test("rejects an unlisted write permission", () => {
    rejects(
      [
        {
          file: ".github/workflows/check.yml",
          from: "  check:\n    name: Check\n    runs-on: namespace-profile-linux-default\n    permissions:\n      contents: read",
          to: "  check:\n    name: Check\n    runs-on: namespace-profile-linux-default\n    permissions:\n      contents: write",
        },
      ],
      /grants contents: write/,
    )
  })
})
