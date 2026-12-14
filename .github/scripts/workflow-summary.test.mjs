// Run with: node --test ".github/scripts/*.test.mjs"
//
// node:test runs registered suites and tests itself, so `void` marks the
// promises describe and test return as intentionally unawaited.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { safe, sections } from "./workflow-summary.mjs"

const script = fileURLToPath(new URL("workflow-summary.mjs", import.meta.url))
const scratch = mkdtempSync(path.join(tmpdir(), "workflow-summary-"))
after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/**
 * @param {string} markdown
 * @param {string} name
 */
const row = (markdown, name) =>
  markdown.split("\n").find((line) => line.startsWith(`| ${name} |`))

const COMPILED = {
  MODE: "production",
  SOURCE: "snapshot",
  TAG: "api-reference-1",
  COMPILE: "true",
  DATASET: "abc123",
  MODULES: "10",
  HITS: "7",
  WRITTEN: "2048",
  ELAPSED_MS: "1500",
  CACHE_OUTCOME: "success",
  SAVE_OUTCOME: "success",
}

void describe("workflow-summary", () => {
  void describe("safe", () => {
    void test("quotes plain values and uses the fallback for empty ones", () => {
      assert.equal(safe("v4.0.1"), "`v4.0.1`")
      assert.equal(safe(""), "none")
      assert.equal(safe(undefined, "unknown"), "unknown")
    })

    void test("prints Markdown, spaces and overlong values as invalid", () => {
      for (const value of ["a|b", "x`y", "[link](u)", "a b", "x".repeat(161)]) {
        assert.equal(safe(value), "invalid")
      }
    })
  })

  void describe("prepare-api", () => {
    void test("reports hits, misses and an exact cache hit", () => {
      const markdown = sections["prepare-api"]({
        ...COMPILED,
        CACHE_HIT: "true",
      })
      assert.equal(
        row(markdown, "Compiled"),
        "| Compiled | dataset `abc123`, 10 modules: 7 hits, 3 misses, 2048 bytes written, 1.500s |",
      )
      assert.equal(
        row(markdown, "Compiled cache"),
        "| Compiled cache | exact; saved |",
      )
      assert.equal(
        row(markdown, "Source"),
        "| Source | restored snapshot `api-reference-1` |",
      )
    })

    void test("reports a prefix match by the snapshot tag of its real key", () => {
      // A real restore-keys match: 165 characters, longer than safe allows.
      const key = `compiled-api-v3-Linux-${"c".repeat(64)}-api-reference-${"a".repeat(64)}`
      assert.equal(key.length, 165)
      const prefix = sections["prepare-api"]({
        ...COMPILED,
        CACHE_MATCHED_KEY: key,
        OUTCOMES: "compile=success",
      })
      assert.equal(
        row(prefix, "Compiled cache"),
        `| Compiled cache | prefix from \`api-reference-${"a".repeat(64)}\`, pruned; saved |`,
      )
    })

    void test("says pruned only after a successful compile", () => {
      const key = `compiled-api-v3-Linux-${"c".repeat(64)}-api-reference-${"a".repeat(64)}`
      const failed = sections["prepare-api"]({
        ...COMPILED,
        CACHE_MATCHED_KEY: key,
        SAVE_OUTCOME: "skipped",
        OUTCOMES: "compile=failure",
      })
      assert.match(
        row(failed, "Compiled cache") ?? "",
        /, not pruned; not saved \|$/,
      )
    })

    void test("prints a malformed matched key as invalid", () => {
      for (const key of [
        "compiled-api-v3-x",
        `compiled-api-v3-Linux-${"c".repeat(64)}-api-reference-${"a".repeat(64)}|x`,
        `other-${"c".repeat(64)}-api-reference-${"a".repeat(64)}`,
      ]) {
        const markdown = sections["prepare-api"]({
          ...COMPILED,
          CACHE_MATCHED_KEY: key,
          OUTCOMES: "compile=success",
        })
        assert.equal(
          row(markdown, "Compiled cache"),
          "| Compiled cache | prefix invalid, pruned; saved |",
        )
      }
    })

    void test("reports a miss", () => {
      const miss = sections["prepare-api"]({
        ...COMPILED,
        SAVE_OUTCOME: "skipped",
      })
      assert.equal(
        row(miss, "Compiled cache"),
        "| Compiled cache | miss; not saved |",
      )
    })

    void test("drops invalid or inconsistent counts", () => {
      const markdown = sections["prepare-api"]({
        ...COMPILED,
        HITS: "11",
        WRITTEN: "1e9",
        ELAPSED_MS: "-1",
        DATASET: "a|b",
      })
      assert.equal(row(markdown, "Compiled"), "| Compiled | dataset invalid |")
    })

    void test("lists failed and skipped steps after a failure", () => {
      const markdown = sections["prepare-api"]({
        MODE: "preview",
        COMPILE: "true",
        CACHE_OUTCOME: "failure",
        OUTCOMES:
          "plan=success restore=skipped compile=failure save-compiled= identify=cancelled",
      })
      assert.equal(row(markdown, "Source"), "| Source | not identified |")
      assert.equal(row(markdown, "Compiled"), "| Compiled | not compiled |")
      assert.equal(
        row(markdown, "Compiled cache"),
        "| Compiled cache | restore `failure`; not saved |",
      )
      assert.equal(
        row(markdown, "Skipped steps"),
        "| Skipped steps | restore save-compiled |",
      )
      assert.equal(
        row(markdown, "Failed steps"),
        "| Failed steps | compile identify |",
      )
    })
  })

  void describe("publish and archive", () => {
    void test("reports success, failure and a skip after an earlier failure", () => {
      assert.match(
        sections.publication({ OUTCOME: "success" }),
        /\| Result \| published new release \|/,
      )
      assert.match(
        sections.publication({ OUTCOME: "failure" }),
        /\| Result \| publish `failure` \|/,
      )
      assert.match(
        sections.archive({ OUTCOME: "skipped", RELEASE: "3.19.2" }),
        /\| Result \| not published, an earlier step failed \|\n/,
      )
    })

    void test("derives the archive channel only from a version", () => {
      assert.match(
        sections.archive({ RELEASE: "3.19.2" }),
        /\| Channel \| `v3` \|/,
      )
      assert.match(
        sections.archive({ RELEASE: "latest" }),
        /\| Channel \| none \|/,
      )
    })

    void test("reads the active snapshot source from its file", () => {
      const file = path.join(scratch, "active")
      const missing = sections.snapshot({ ACTIVE_FILE: file })
      assert.equal(
        row(missing, "Active snapshot source"),
        "| Active snapshot source | unknown |",
      )
      writeFileSync(file, "tag=t\nsource=marker\n")
      const marker = sections.snapshot({
        ACTIVE_FILE: file,
        BASE: "api-reference-1",
        EVENT_CHANNEL: "v4",
      })
      assert.equal(
        row(marker, "Active snapshot source"),
        "| Active snapshot source | `marker` |",
      )
      assert.equal(
        row(marker, "Pairing"),
        "| Pairing | `v4` dispatch paired with active snapshot `api-reference-1` |",
      )
    })
  })

  void describe("production", () => {
    const REVISION = "b".repeat(40)
    const TAG = `api-reference-${"a".repeat(64)}`
    const DEPLOYED = {
      PLAN_OUTCOME: "success",
      DEPLOY_PLANNED: "true",
      WEBSITE_REVISION: REVISION,
      PRIOR_TAG: TAG,
      PRIOR_SOURCE: "marker",
      TARGET_TAG: TAG,
      CACHE_OUTCOME: "success",
      CACHE_MATCHED: "true",
      CACHE_SAVE_OUTCOME: "success",
      DEPLOY_OUTCOME: "success",
      BUILT: "true",
      CHANNELS_OUTCOME: "success",
      RECORD_OUTCOME: "success",
      SEARCH_SCOPE: "markdown",
      SEARCH_OUTCOME: "success",
    }

    void test("reports a deploy", () => {
      const markdown = sections.production(DEPLOYED)
      assert.match(markdown, /^### Production deploy\n/)
      assert.equal(
        row(markdown, "Active snapshot before"),
        `| Active snapshot before | \`${TAG}\` (\`marker\`) |`,
      )
      assert.equal(
        row(markdown, "Astro cache"),
        "| Astro cache | earlier revision; save `success` |",
      )
      assert.equal(
        row(markdown, "Website build"),
        "| Website build | built; deploy `success` |",
      )
      assert.equal(
        row(markdown, "Search"),
        "| Search | `markdown`, `success` |",
      )
      assert.doesNotMatch(markdown, /gh workflow run/)
    })

    void test("names the mode and steps that never ran", () => {
      const retry = sections.production({
        PLAN_OUTCOME: "success",
        DEPLOY_PLANNED: "false",
        WEBSITE_REVISION: REVISION,
        SEARCH_SCOPE: "all",
        SEARCH_OUTCOME: "success",
      })
      assert.match(retry, /^### Production search-only retry\n/)
      assert.equal(
        row(retry, "Website build"),
        "| Website build | not deployed; deploy not run |",
      )
      assert.equal(row(retry, "Target snapshot"), "| Target snapshot | none |")
      const unplanned = sections.production({ PLAN_OUTCOME: "failure" })
      assert.match(unplanned, /^### Production not planned\n/)
      assert.equal(row(unplanned, "Search"), "| Search | not planned |")
      assert.match(
        sections.production({ ...DEPLOYED, FORCE: "true" }),
        /\| Astro cache \| discarded; /,
      )
    })

    void test("prints the search-only retry after a failed sync", () => {
      const markdown = sections.production({
        ...DEPLOYED,
        SEARCH_SCOPE: "api-reference",
        SEARCH_OUTCOME: "failure",
      })
      assert.match(
        markdown,
        new RegExp(
          `\n    gh workflow run production\\.yml --ref main -f search_only_revision=${REVISION} -f mixedbread_scope=api-reference\n`,
        ),
      )
    })

    void test("never prints a retry built from unvalidated values", () => {
      for (const env of [
        { WEBSITE_REVISION: "main; rm -rf /" },
        { WEBSITE_REVISION: REVISION.slice(1) },
        { SEARCH_SCOPE: "markdown -f x=y" },
      ]) {
        const markdown = sections.production({
          ...DEPLOYED,
          ...env,
          SEARCH_OUTCOME: "failure",
        })
        assert.doesNotMatch(markdown, /gh workflow run/)
        assert.match(markdown, /See the search step log for the retry/)
      }
    })

    void test("rejects malformed snapshot tags", () => {
      const markdown = sections.production({
        ...DEPLOYED,
        PRIOR_TAG: "api-reference-1",
        TARGET_TAG: `${TAG}|`,
      })
      assert.match(row(markdown, "Active snapshot before") ?? "", /\| none \(/)
      assert.equal(
        row(markdown, "Target snapshot"),
        "| Target snapshot | none |",
      )
    })
  })

  void describe("preview", () => {
    const PREVIEW = {
      PULL_REQUEST: "42",
      HEAD_SHA: "a".repeat(40),
      BASE_SHA: "b".repeat(40),
      MODE: "fork",
      API_SOURCE: "snapshot",
      API_TAG: `api-reference-${"c".repeat(64)}`,
      CACHE_OUTCOME: "success",
      CACHE_HIT: "true",
      SEARCH_CHANGED: "true",
      DEPLOY_OUTCOME: "success",
    }

    void test("reports a built preview from the active snapshot", () => {
      const dist = mkdtempSync(path.join(scratch, "dist-"))
      const markdown = sections.preview({ ...PREVIEW, DIST_DIR: dist })
      assert.match(markdown, /^### Preview for PR #42 \(`fork`\)\n/)
      assert.equal(
        row(markdown, "API reference"),
        `| API reference | active snapshot \`${PREVIEW.API_TAG}\` |`,
      )
      assert.equal(
        row(markdown, "Astro cache"),
        "| Astro cache | production cache for the base commit |",
      )
      assert.equal(
        row(markdown, "Website build"),
        "| Website build | built and deployed |",
      )
      assert.equal(
        row(markdown, "Search"),
        "| Search | preview store for changed content |",
      )
    })

    void test("reports generated data, an unchanged build and a failed deploy", () => {
      const generated = sections.preview({
        ...PREVIEW,
        API_SOURCE: "generated",
        API_TAG: "",
        CACHE_OUTCOME: "skipped",
        SEARCH_CHANGED: "false",
        DIST_DIR: path.join(scratch, "missing"),
      })
      assert.equal(
        row(generated, "API reference"),
        "| API reference | generated from source |",
      )
      assert.equal(
        row(generated, "Astro cache"),
        "| Astro cache | not restored (generated API data) |",
      )
      assert.equal(
        row(generated, "Website build"),
        "| Website build | skipped, deployment unchanged |",
      )
      const failed = sections.preview({
        ...PREVIEW,
        PULL_REQUEST: "4|2",
        DEPLOY_OUTCOME: "failure",
      })
      assert.match(failed, /^### Preview for PR #unknown /)
      assert.equal(
        row(failed, "Website build"),
        "| Website build | deploy `failure` |",
      )
    })
  })

  void describe("command", () => {
    void test("appends the section to GITHUB_STEP_SUMMARY", () => {
      const summary = path.join(scratch, "summary.md")
      const env = {
        ...process.env,
        GITHUB_STEP_SUMMARY: summary,
        REVISION: "abc",
      }
      for (let run = 0; run < 2; run++) {
        assert.equal(
          spawnSync(process.execPath, [script, "deployment"], { env }).status,
          0,
        )
      }
      const markdown = readFileSync(summary, "utf8")
      assert.equal(markdown.match(/### Production deployment/g)?.length, 2)
      assert.match(markdown, /\| Website revision \| `abc` on main \|/)
    })

    void test("rejects an unknown section", () => {
      const run = spawnSync(process.execPath, [script, "toString"], {
        encoding: "utf8",
      })
      assert.equal(run.status, 2)
      assert.match(run.stderr, /usage/)
    })
  })
})
