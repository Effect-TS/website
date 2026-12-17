// Run with: node --test ".github/scripts/*.test.mjs"
import assert from "node:assert/strict"
import path from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { checkWorkflows, loadRepository } from "./check-workflow-invariants.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const real = loadRepository(root)
const by = (steps, text) =>
  steps.find((s) =>
    [s.id, s.uses, s.run, s.with?.ref].some((v) =>
      String(v ?? "").includes(text),
    ),
  )
const swap = (steps, a, b) => {
  const i = steps.indexOf(by(steps, a))
  const j = steps.indexOf(by(steps, b))
  steps.splice(i, 0, steps.splice(j, 1)[0])
}
const reject = (pattern, mutate) => {
  const repo = structuredClone(real)
  mutate({
    check: repo.workflows["check.yml"],
    preview: repo.workflows["preview.yml"],
    prod: repo.workflows["production.yml"],
    pub: repo.workflows["publish.yml"],
    arch: repo.workflows["api-archive.yml"],
    setup: repo.actions.setup.runs.steps,
    api: repo.actions["prepare-api"].runs.steps,
  })
  const failures = checkWorkflows(repo)
  assert.ok(failures.length > 0, `expected failure matching ${pattern}`)
  assert.match(failures.join("\n"), pattern)
}

void describe("check-workflow-invariants", () => {
  void test("accepts real repository workflows and local actions", () => {
    assert.deepEqual(checkWorkflows(real), [])
  })

  void test("rejects violated security and production invariants", () => {
    reject(/missing permissions/, ({ check }) => delete check.permissions)
    reject(/grants contents: write/, ({ check }) => {
      check.jobs.extra = { permissions: { contents: "write" }, steps: [] }
    })
    reject(/PR reads secrets\.CF_TOKEN/, ({ check }) => {
      check.on = ["pull_request", "workflow_dispatch"]
      check.jobs.check.env = { T: "${{ secrets.CF_TOKEN }}" }
    })
    reject(/PR secrets/, ({ check }) => {
      check.jobs.sub = { secrets: "inherit" }
    })
    reject(/PR touches production/, ({ preview }) => {
      preview.jobs.deploy.environment = "Production"
    })
    // A preview must never opt into production JSON archives.
    reject(/PR touches production/, ({ preview }) => {
      preview.jobs.deploy.env = {
        ...preview.jobs.deploy.env,
        API_REFERENCE_JSON_ARCHIVES: "${{ vars.API_REFERENCE_JSON_ARCHIVES }}",
      }
    })
    reject(/PR touches production/, ({ check }) => {
      check.jobs.check.env = { API_REFERENCE_JSON_ARCHIVES: "true" }
    })
    reject(/runVerify/, ({ preview }) => {
      by(preview.jobs.deploy.steps, "verify").with.script = "runVerify()"
    })
    reject(/unconditional runVerify/, ({ preview }) => {
      by(preview.jobs.deploy.steps, "verify").if = false
    })
    reject(/head\.sha/, ({ preview }) => {
      by(preview.jobs.deploy.steps, "head.sha").with.ref =
        "${{ github.event.pull_request.head.ref }}"
    })
    reject(/direct cache/, ({ preview }) => {
      by(preview.jobs.deploy.steps, "astro-cache").uses = "actions/cache@v5"
    })
    reject(/setup-node saves PR cache/, ({ setup }) => {
      by(setup, "setup-node@").with.cache = "pnpm"
    })
    reject(/setup-node saves PR cache/, ({ setup }) => {
      delete by(setup, "setup-node@").with["package-manager-cache"]
    })
    reject(/unguarded cache save/, ({ api }) => {
      by(api, "cache/save@").if =
        "inputs.mode == 'production' || inputs.mode == 'archive'"
    })
    reject(/must not run on push/, ({ check }) => {
      check.on.push = { branches: ["main"] }
    })
    reject(/missing check or test/, ({ check }) => delete check.jobs.test)
    reject(/bad checkout ref/, ({ check }) => {
      check.jobs.test.steps.push({ uses: "actions/checkout@v6" })
    })
    reject(/must queue/, ({ prod }) => {
      delete prod.jobs.deploy.concurrency.queue
    })
    reject(/ref mismatch/, ({ prod }) => {
      prod.jobs.check.with.website_ref = "${{ github.sha }}"
    })
    reject(/bad if/, ({ prod }) => {
      prod.jobs.deploy.if = "always()"
    })
    reject(/bad marker/, ({ prod }) => {
      by(prod.jobs.deploy.steps, "record-active").if =
        "always() && steps.deploy.outcome == 'success'"
    })
    reject(/mixedbread sync/, ({ prod }) => {
      swap(prod.jobs.deploy.steps, "record-active", "mixedbread sync")
    })
    reject(/publish-snapshot/, ({ pub }) => {
      pub.jobs["publish-snapshot"].if =
        "needs.resolve-snapshot.outputs.published != 'true'"
    })
    reject(/deploy-production/, ({ pub }) => {
      pub.jobs["deploy-production"].if =
        "!cancelled() && needs.resolve-snapshot.result == 'success' && (needs.publish-snapshot.result == 'success' || needs.publish-snapshot.result == 'skipped')"
    })
    reject(/mode: archive/, ({ arch }) => {
      by(arch.jobs.archive.steps, "prepare-api").with.mode = "production"
    })
    reject(/archive needs main/, ({ arch }) => delete arch.jobs.archive.if)
    reject(/publish-archive misplaced/, ({ prod }) => {
      prod.jobs.deploy.steps.push({
        run: "vp exec api-reference publish-archive",
      })
    })
    reject(/publish-render misplaced/, ({ arch }) => {
      arch.jobs.archive.steps.push({
        run: "vp exec api-reference publish-render",
      })
    })
    reject(/archive checkout creds/, ({ arch }) => {
      delete by(arch.jobs.archive.steps, "checkout@").with
    })
    reject(/archive R2 credentials/, ({ arch }) => {
      by(arch.jobs.archive.steps, "check-api-archive").env.R2_ACCESS_KEY_ID =
        "${{ secrets.R2_ACCESS_KEY_ID }}"
    })
    reject(/archive R2 credentials/, ({ arch }) => {
      arch.jobs.archive.env.R2 = "${{ secrets.R2_SECRET_ACCESS_KEY }}"
    })
  })
})
