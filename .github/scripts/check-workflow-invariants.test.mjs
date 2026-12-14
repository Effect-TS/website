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
