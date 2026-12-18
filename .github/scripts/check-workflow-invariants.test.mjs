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
    // Automatic archives after Publish.
    reject(/needs api-archive queue/, ({ arch }) => {
      arch.concurrency.group = "publish-api-reference"
    })
    reject(/must queue/, ({ arch }) => delete arch.concurrency.queue)
    reject(/workflow_dispatch only/, ({ arch }) => {
      arch.on.workflow_call = { inputs: {} }
    })
    reject(/if_absent must default to false/, ({ arch }) => {
      arch.on.workflow_dispatch.inputs.if_absent.default = true
    })
    reject(/archive ignores if_absent/, ({ arch }) => {
      const step = by(arch.jobs.archive.steps, "publish-archive")
      step.run = step.run.replace("--if-absent", "")
    })
    reject(/grants actions: write/, ({ prod }) => {
      prod.jobs.deploy.permissions.actions = "write"
    })
    reject(/must follow a finished deploy-production/, ({ pub }) => {
      pub.jobs["dispatch-archive"].if = "always()"
    })
    reject(/must follow a finished deploy-production/, ({ pub }) => {
      pub.jobs["dispatch-archive"].needs = ["resolve-snapshot"]
    })
    reject(/needs exactly actions: write/, ({ pub }) => {
      pub.jobs["dispatch-archive"].permissions["deployments"] = "none"
    })
    reject(/needs exactly actions: write/, ({ pub }) => {
      pub.jobs["dispatch-archive"].permissions.packages = "read"
    })
    reject(/needs exactly actions: write/, ({ pub }) => {
      pub.jobs["dispatch-archive"].permissions = "read-all"
    })
    reject(/grants contents: write/, ({ pub }) => {
      pub.jobs["dispatch-archive"].permissions.contents = "write"
    })
    reject(/checkout must pin/, ({ pub }) => {
      by(pub.jobs["dispatch-archive"].steps, "checkout@").with.ref = "main"
    })
    reject(/checkout must pin/, ({ pub }) => {
      delete by(pub.jobs["dispatch-archive"].steps, "checkout@").with[
        "persist-credentials"
      ]
    })
    reject(/no secrets/, ({ pub }) => {
      by(pub.jobs["dispatch-archive"].steps, "targets").env.R2 =
        "${{ secrets.R2_ACCESS_KEY_ID }}"
    })
    reject(/no secrets/, ({ pub }) => {
      pub.jobs["dispatch-archive"].secrets = "inherit"
    })
    reject(/no secrets/, ({ pub }) => {
      pub.jobs["dispatch-archive"].uses = "./.github/workflows/api-archive.yml"
    })
    reject(/archive-targets must get the production result/, ({ pub }) => {
      const step = by(pub.jobs["dispatch-archive"].steps, "targets")
      step.run = step.run.replace(/\s*\\\n\s*--production-result "\$\w+"/, "")
    })
    reject(/archive-targets must get the production result/, ({ pub }) => {
      const step = by(pub.jobs["dispatch-archive"].steps, "targets")
      for (const k of Object.keys(step.env)) {
        if (step.env[k].includes("deploy-production.result")) {
          step.env[k] = "success"
        }
      }
    })
    reject(/must dispatch archive-targets results/, ({ pub }) => {
      const step = by(pub.jobs["dispatch-archive"].steps, "workflow run")
      step.env.EXTRA = "${{ github.event.client_payload.release }}"
    })
    reject(/must dispatch archive-targets results/, ({ pub }) => {
      const step = by(pub.jobs["dispatch-archive"].steps, "workflow run")
      step.run += '\ngh workflow run api-archive.yml -f release="$V3"\n'
    })
    reject(/must dispatch archive-targets results/, ({ pub }) => {
      const step = by(pub.jobs["dispatch-archive"].steps, "workflow run")
      step.run = step.run.replace("if_absent=true", "if_absent=false")
    })
    reject(/must dispatch archive-targets results/, ({ pub }) => {
      const step = by(pub.jobs["dispatch-archive"].steps, "workflow run")
      step.run += '\neval "$retry"\n'
    })
    reject(/must dispatch archive-targets results/, ({ pub }) => {
      const step = by(pub.jobs["dispatch-archive"].steps, "workflow run")
      step.run += '\necho "$(gh workflow run api-archive.yml)"\n'
    })
    reject(
      /must dispatch archive-targets results with if_absent/,
      ({ pub }) => {
        const step = by(pub.jobs["dispatch-archive"].steps, "workflow run")
        step.run = step.run.replace("-f if_absent=true", "")
      },
    )
    reject(/parses JSON/, ({ pub }) => {
      by(pub.jobs["dispatch-archive"].steps, "workflow run").run +=
        "\ngh api repos/x/releases | jq .\n"
    })
  })

  void test("accepts dispatch-archive steps whatever their variable names", () => {
    const repo = structuredClone(real)
    const job = repo.workflows["publish.yml"].jobs["dispatch-archive"]
    // Permissions in another order are the same grants.
    job.permissions = Object.fromEntries(
      Object.entries(job.permissions).reverse(),
    )
    const step = by(job.steps, "workflow run")
    const renames = Object.fromEntries(
      Object.keys(step.env).map((k) => [k, `ARCHIVE_${k}`]),
    )
    step.env = Object.fromEntries(
      Object.entries(step.env).map(([k, v]) => [renames[k], v]),
    )
    for (const [from, to] of Object.entries(renames)) {
      step.run = step.run.replaceAll(`$${from}`, `$${to}`)
    }
    step.run = step.run
      .replaceAll("args", "dispatch_args")
      .replaceAll("retry", "again")
    const targets = by(job.steps, "targets")
    for (const k of Object.keys(targets.env)) {
      targets.env[`RUN_${k}`] = targets.env[k]
      delete targets.env[k]
      targets.run = targets.run.replaceAll(`"$${k}"`, `"$RUN_${k}"`)
    }
    assert.deepEqual(checkWorkflows(repo), [])
  })
})
