// Checks the trust, deployment and publication invariants listed in
// .github/WORKFLOWS.md. actionlint checks syntax and types; this checks what
// the workflows are allowed to do. Rules find jobs by behavior (what their
// steps run, with local composite actions inlined), not by file or job name.
//
//   node .github/scripts/check-workflow-invariants.mjs [repository root]
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { parse } from "yaml"

const root = path.resolve(process.argv[2] ?? ".")
const failures = new Set()
const fail = (where, message) => {
  failures.add(`${where}: ${message}`)
}

// Write access each workflow file may grant, as "<file> <job|*> <scope>".
// Adding one is a trust decision: update WORKFLOWS.md in the same change.
const WRITE_PERMISSIONS = new Set([
  "publish.yml publish-snapshot contents",
  "preview.yml deploy pull-requests",
  // The active snapshot marker. The caller grants what production.yml uses.
  "production.yml deploy deployments",
  "publish.yml deploy-production deployments",
])

// The clause that turns a step off under pull_request_target, which runs in
// main's cache scope.
const NOT_PULL_REQUEST_TARGET = "github.event_name != 'pull_request_target'"
const PULL_REQUEST_CHECKOUT = "${{ github.event.pull_request.head.sha }}"
const TRUSTED_CHECKOUT = "${{ github.workflow_sha }}"

const read = (file) => parse(readFileSync(path.join(root, file), "utf8"))
const text = (value) => (value === undefined ? "" : JSON.stringify(value))
const uses = (entry, prefix) =>
  typeof entry.step.uses === "string" && entry.step.uses.startsWith(prefix)
const runText = (entry) => entry.step.run ?? ""

const workflowDir = ".github/workflows"
const workflows = new Map(
  readdirSync(path.join(root, workflowDir))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => [name, read(path.join(workflowDir, name))]),
)

const actionCache = new Map()
const loadAction = (ref) => {
  const directory = ref.replace(/^\.\//, "").replace(/\/$/, "")
  if (!actionCache.has(directory)) {
    const file = ["action.yml", "action.yaml"]
      .map((name) => path.join(directory, name))
      .find((candidate) => existsSync(path.join(root, candidate)))
    actionCache.set(directory, file ? { file, action: read(file) } : undefined)
  }
  return actionCache.get(directory)
}

// Steps with local composite actions inlined. Each entry keeps the step, the
// actions it came from, and its own condition plus every enclosing one.
const expand = (steps, where, origin = [], conditions = []) =>
  (steps ?? []).flatMap((step) => {
    const own = step.if === undefined ? conditions : [...conditions, step.if]
    const entry = { step, origin, conditions: own }
    if (typeof step.uses !== "string" || !step.uses.startsWith("./")) {
      return [entry]
    }
    const loaded = loadAction(step.uses)
    if (loaded === undefined) {
      fail(where, `local action ${step.uses} has no action.yml`)
      return [entry]
    }
    if (loaded.action.runs?.using !== "composite") {
      return [entry]
    }
    const directory = step.uses.replace(/^\.\//, "").replace(/\/$/, "")
    return [
      entry,
      ...expand(
        loaded.action.runs.steps,
        loaded.file,
        [...origin, directory],
        own,
      ),
    ]
  })

// Splits an expression on a top-level operator, skipping parentheses and
// string literals.
const splitTopLevel = (expression, operator) => {
  const parts = []
  let depth = 0
  let quoted = false
  let start = 0
  for (let index = 0; index < expression.length; index++) {
    const char = expression[index]
    if (char === "'") {
      quoted = !quoted
    } else if (!quoted && char === "(") {
      depth++
    } else if (!quoted && char === ")") {
      depth--
    } else if (
      !quoted &&
      depth === 0 &&
      expression.startsWith(operator, index)
    ) {
      parts.push(expression.slice(start, index))
      start = index + operator.length
      index += operator.length - 1
    }
  }
  parts.push(expression.slice(start))
  return parts.map((part) => part.replace(/\s+/g, " ").trim())
}

const FALSY = new Set(["''", "false", "null", "0"])

// True when an expression is false under pull_request_target: every
// top-level `||` branch is a falsy literal or has NOT_PULL_REQUEST_TARGET as
// a top-level `&&` clause. Deliberately syntactic: anything else fails.
const offUnderPullRequestTarget = (expression) =>
  splitTopLevel(expression, "||").every(
    (branch) =>
      FALSY.has(branch) ||
      splitTopLevel(branch, "&&").includes(NOT_PULL_REQUEST_TARGET),
  )

// `if:` values are expressions with or without `${{ }}`.
const condition = (value) =>
  String(value)
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")

// `with:` values are literals unless the whole value is one `${{ }}`.
const inputOff = (value) => {
  if (value === undefined) {
    return false
  }
  const match = /^\$\{\{([\s\S]*)\}\}$/.exec(String(value).trim())
  return match
    ? offUnderPullRequestTarget(match[1])
    : ["", "false"].includes(String(value).trim())
}

const stepOff = (entry) =>
  entry.conditions.some((value) => offUnderPullRequestTarget(condition(value)))

const triggersOf = (workflow) => {
  const on = workflow.on ?? workflow[true]
  if (typeof on === "string") {
    return [on]
  }
  if (Array.isArray(on)) {
    return on
  }
  return Object.keys(on ?? {})
}

// Triggers that can start each workflow, following reusable workflow calls.
const callers = new Map()
for (const [name, workflow] of workflows) {
  for (const job of Object.values(workflow.jobs ?? {})) {
    const match = /^\.\/\.github\/workflows\/(.+)$/.exec(job.uses ?? "")
    if (match) {
      callers.set(match[1], [...(callers.get(match[1]) ?? []), name])
    }
  }
}
const effectiveTriggers = (name, seen = new Set()) => {
  if (seen.has(name)) {
    return new Set()
  }
  seen.add(name)
  const result = new Set(
    triggersOf(workflows.get(name)).filter((t) => t !== "workflow_call"),
  )
  for (const caller of callers.get(name) ?? []) {
    for (const trigger of effectiveTriggers(caller, seen)) {
      result.add(trigger)
    }
  }
  return result
}

const jobs = [...workflows].flatMap(([file, workflow]) =>
  Object.entries(workflow.jobs ?? {}).map(([id, job]) => ({
    file,
    id,
    job,
    workflow,
    where: `${workflowDir}/${file} jobs.${id}`,
    steps: expand(job.steps, `${workflowDir}/${file} jobs.${id}`),
    triggers: effectiveTriggers(file),
  })),
)

for (const [file, workflow] of workflows) {
  const where = `${workflowDir}/${file}`
  // 1. Every workflow states its token permissions.
  if (workflow.permissions === undefined) {
    fail(where, "set top-level `permissions` (use {} or contents: read)")
  }
  // 2. Workflows that pull requests can start never read repository secrets.
  const triggers = effectiveTriggers(file)
  if (triggers.has("pull_request") && !triggers.has("pull_request_target")) {
    const secrets = new Set(
      text(workflow).match(/secrets\.[A-Za-z0-9_]+/g) ?? [],
    )
    secrets.delete("secrets.GITHUB_TOKEN")
    if (secrets.size > 0) {
      fail(where, `pull_request workflow reads ${[...secrets].join(", ")}`)
    }
  }
}

const CHECK_WORKFLOW = "./.github/workflows/check.yml"
const PRODUCTION_WORKFLOW = "./.github/workflows/production.yml"
const MAIN_ONLY = "github.ref == 'refs/heads/main'"
// Groups whose waiting runs (API events, rollbacks) must never be replaced.
const QUEUED_GROUPS = new Set(["production", "publish-api-reference"])

const needsOf = (job) =>
  job.needs === undefined ? [] : [job.needs].flat().map(String)
const clauses = (value) =>
  value === undefined ? [] : splitTopLevel(condition(value), "&&")
const normalize = (value) => String(value ?? "").replace(/\s+/g, "")

// True when the job, or a job it needs transitively, runs only on main.
const restrictedToMain = (workflow, id, seen = new Set()) => {
  if (seen.has(id)) {
    return false
  }
  seen.add(id)
  const job = workflow.jobs?.[id] ?? {}
  return (
    clauses(job.if).includes(MAIN_ONLY) ||
    needsOf(job).some((need) => restrictedToMain(workflow, need, seen))
  )
}

// 9. A prod deploy needs a job that calls check.yml with the revision the
// deploy checks out, and runs only when that job passed.
const checkGate = (job, workflow, where, steps) => {
  const checkout = steps.find(
    (entry) => entry.origin.length === 0 && uses(entry, "actions/checkout@"),
  )
  let revision = String(checkout?.step.with?.ref ?? "")
  const fromEnv = /^\$\{\{\s*env\.(\w+)\s*\}\}$/.exec(revision.trim())
  if (fromEnv) {
    revision = job.env?.[fromEnv[1]] ?? ""
  }
  const gates = needsOf(job).filter(
    (need) => workflow.jobs?.[need]?.uses === CHECK_WORKFLOW,
  )
  if (gates.length === 0) {
    fail(
      where,
      `deploys --stage prod without needing a job that calls ${CHECK_WORKFLOW}`,
    )
  }
  for (const gate of gates) {
    const checked = workflow.jobs[gate].with?.website_ref
    if (revision === "" || normalize(checked) !== normalize(revision)) {
      fail(
        where,
        `deploys ${revision || "the default checkout"} but jobs.${gate} checks ${checked ?? "the default checkout"}; pass the same expression as website_ref`,
      )
    }
    if (
      job.if !== undefined &&
      !clauses(job.if).includes(`needs.${gate}.result == 'success'`)
    ) {
      fail(
        where,
        `has an if: without top-level \`needs.${gate}.result == 'success'\`, so it can deploy after failed checks`,
      )
    }
  }
}

const isProduction = (job) =>
  job.environment === "Production" || job.environment?.name === "Production"

for (const { file, id, job, workflow, where, steps, triggers } of jobs) {
  // 3. Write access is allowlisted.
  for (const [scope, permissions] of [
    ["*", workflow.permissions],
    [id, job.permissions],
  ]) {
    let entries = []
    if (permissions === "write-all") {
      entries = [["all", "write"]]
    } else if (typeof permissions === "object" && permissions !== null) {
      entries = Object.entries(permissions)
    }
    for (const [name, level] of entries) {
      if (
        level === "write" &&
        !WRITE_PERMISSIONS.has(`${file} ${scope} ${name}`)
      ) {
        fail(
          where,
          `grants ${name}: write; allowlist it in WRITE_PERMISSIONS and document why`,
        )
      }
    }
  }

  // 4. Composite actions declare a shell for every run step.
  for (const entry of steps) {
    if (
      entry.origin.length > 0 &&
      entry.step.run !== undefined &&
      !entry.step.shell
    ) {
      fail(
        entry.origin.at(-1),
        `run step "${entry.step.name ?? entry.step.id ?? entry.step.run.split("\n")[0]}" needs \`shell\``,
      )
    }
  }

  const deployIndex = steps.findIndex((entry) =>
    /deploy --stage prod\b|"?--stage"?\s+"?prod\b/.test(runText(entry)),
  )
  const deploysProduction = deployIndex !== -1
  const snapshotPublish = steps.some((entry) =>
    /api-reference\s+snapshot\s+publish\b/.test(runText(entry)),
  )
  const publishesApiReference =
    snapshotPublish ||
    steps.some((entry) =>
      /api-reference\s+publish-render\b/.test(runText(entry)),
    )
  const usesR2 =
    /R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)|API_REFERENCE_REMOTE/.test(
      text(job) + steps.map((entry) => text(entry.step)).join(""),
    )

  // 5. Nothing a pull request can start touches production.
  const prTriggered = [
    "pull_request",
    "pull_request_target",
    "workflow_run",
  ].filter((trigger) => triggers.has(trigger))
  if (
    prTriggered.length > 0 &&
    (deploysProduction || publishesApiReference || usesR2)
  ) {
    fail(
      where,
      `reachable from ${prTriggered.join(", ")} but deploys production, publishes the API reference or reads R2/remote settings`,
    )
  }

  // 6. Production deploys run one at a time, in the Production environment,
  // only for the current origin/main revision.
  if (deploysProduction) {
    if (!isProduction(job)) {
      fail(where, "deploys --stage prod outside the Production environment")
    }
    if ((job.concurrency ?? workflow.concurrency)?.group !== "production") {
      fail(where, "deploys --stage prod outside concurrency group production")
    }
    if (
      !steps
        .slice(0, deployIndex)
        .some((entry) => runText(entry).includes("origin/main"))
    ) {
      fail(
        where,
        "deploys --stage prod without first checking the revision is origin/main",
      )
    }
    checkGate(job, workflow, where, steps)
  }

  // 7. Snapshots publish in the publish-api-reference group; rendered pages
  // publish from Production, on main.
  if (publishesApiReference) {
    if (snapshotPublish) {
      if (
        (job.concurrency ?? workflow.concurrency)?.group !==
        "publish-api-reference"
      ) {
        fail(
          where,
          "publishes a snapshot outside concurrency group publish-api-reference",
        )
      }
    } else {
      if (!isProduction(job)) {
        fail(
          where,
          "renders to the API reference bucket outside the Production environment",
        )
      }
      const mainOnly =
        /refs\/heads\/main/.test(job.if ?? "") ||
        steps.some((entry) => runText(entry).includes("origin/main"))
      if (!mainOnly) {
        fail(
          where,
          "publishes rendered API pages without restricting the job to main",
        )
      }
    }
  }

  // 14. Only the prod deploy job records the active snapshot, only once its
  // deploy (whose build verifies API reference links) succeeded and before
  // search indexes it, and only it changes the production search index.
  const recordIndex = steps.findIndex((entry) =>
    /api-reference\s+snapshot\s+record-active\b/.test(runText(entry)),
  )
  const syncIndexes = steps.flatMap((entry, index) =>
    /mixedbread\s+sync\b/.test(runText(entry)) ? [index] : [],
  )
  if ((recordIndex !== -1 || syncIndexes.length > 0) && !deploysProduction) {
    fail(
      where,
      "records the active snapshot or synchronizes search outside the prod deploy job",
    )
  }
  if (recordIndex !== -1 && deploysProduction) {
    // A skipped deploy also lets later steps pass success(), so the write
    // must name the deploy's own outcome.
    const deployId = steps[deployIndex].step.id
    const record = steps[recordIndex]
    if (
      recordIndex < deployIndex ||
      deployId === undefined ||
      !record.conditions.some((value) =>
        clauses(value).includes(`steps.${deployId}.outcome == 'success'`),
      ) ||
      record.conditions.some((value) =>
        /always\(\)|failure\(\)|cancelled\(\)/.test(String(value)),
      )
    ) {
      fail(
        where,
        "records the active snapshot without a top-level `steps.<deploy id>.outcome == 'success'` clause after the deploy step",
      )
    }
    if (syncIndexes.some((index) => index < recordIndex)) {
      fail(where, "synchronizes search before recording the active snapshot")
    }
    if (record.step["continue-on-error"] !== undefined) {
      fail(where, "records the active snapshot with continue-on-error")
    }
  }

  // 10. Repository writes and snapshot publishes run only on main.
  const writesContents =
    job.permissions === "write-all" || job.permissions?.contents === "write"
  if ((writesContents || snapshotPublish) && !restrictedToMain(workflow, id)) {
    fail(
      where,
      `writes the repository without \`${MAIN_ONLY}\` as a top-level clause of its if: or a needed job's`,
    )
  }

  // 11. A call to production.yml after jobs that may be skipped states when
  // to continue: a skipped need otherwise skips it, and always() would also
  // deploy after a cancellation.
  if (job.uses === PRODUCTION_WORKFLOW && needsOf(job).length > 0) {
    const own = clauses(job.if)
    const missing = needsOf(job).filter(
      (need) => !own.includes(`needs.${need}.result == 'success'`),
    )
    if (!own.includes("!cancelled()") || /always\(\)/.test(String(job.if))) {
      fail(
        where,
        "calls production.yml without `!cancelled() &&` (and no always()) in its if:",
      )
    }
    if (missing.length > 0) {
      fail(
        where,
        `calls production.yml without top-level ${missing.map((need) => `needs.${need}.result == 'success'`).join(", ")}`,
      )
    }
  }

  // 8. pull_request_target runs pull request code in main's cache scope with
  // secrets. A new push cancels the run, trusted code from the workflow's own
  // commit re-checks the live pull request before the approved head SHA is
  // checked out, and nothing saves a cache.
  if (!triggers.has("pull_request_target")) {
    continue
  }
  const concurrency = workflow.concurrency ?? job.concurrency
  if (
    !/pull_request\.number/.test(concurrency?.group ?? "") ||
    concurrency["cancel-in-progress"] !== true
  ) {
    fail(
      where,
      "pull_request_target needs a per-PR concurrency group with cancel-in-progress: true so a new push cancels an approved run",
    )
  }

  steps.forEach((entry, index) => {
    if (!uses(entry, "actions/checkout@")) {
      return
    }
    const ref = String(entry.step.with?.ref ?? "")
    if (!/pull_request\.head|head_ref|refs\/pull/.test(ref)) {
      return
    }
    if (ref !== PULL_REQUEST_CHECKOUT) {
      fail(
        where,
        `checks out ${ref}; check out ${PULL_REQUEST_CHECKOUT}, the approved commit`,
      )
    }
    if (entry.step.with?.["persist-credentials"] !== false) {
      fail(
        where,
        "checks out pull request code without persist-credentials: false",
      )
    }
    if (!verifiedBefore(steps.slice(0, index))) {
      fail(
        where,
        `checks out pull request code without first running runVerify from a ${TRUSTED_CHECKOUT} checkout in an unconditional github-script step`,
      )
    }
  })

  for (const entry of steps) {
    const name = entry.step.name ?? entry.step.uses
    if (uses(entry, "actions/cache@") || uses(entry, "actions/cache/save@")) {
      if (!stepOff(entry)) {
        fail(
          where,
          `${name} saves a cache in main's scope; add \`${NOT_PULL_REQUEST_TARGET} &&\` as a top-level clause of its condition`,
        )
      }
    }
    if (uses(entry, "actions/setup-node@") && !stepOff(entry)) {
      const options = entry.step.with ?? {}
      if (
        !inputOff(options.cache ?? "") ||
        !inputOff(options["package-manager-cache"])
      ) {
        fail(
          where,
          `${name} can save a package cache; turn off cache and package-manager-cache with \`${NOT_PULL_REQUEST_TARGET} &&\``,
        )
      }
    }
  }
}

// 12. Deployments and publications queue rather than replace each other.
for (const [file, workflow] of workflows) {
  const scopes = [
    ["", workflow.concurrency],
    ...Object.entries(workflow.jobs ?? {}).map(([id, job]) => [
      ` jobs.${id}`,
      job.concurrency,
    ]),
  ]
  for (const [scope, concurrency] of scopes) {
    if (
      QUEUED_GROUPS.has(concurrency?.group) &&
      (concurrency["cancel-in-progress"] !== false ||
        concurrency.queue !== "max")
    ) {
      fail(
        `${workflowDir}/${file}${scope}`,
        `concurrency group ${concurrency.group} needs cancel-in-progress: false and queue: max`,
      )
    }
  }
}

// 13. check.yml, the deployment gate, checks out the revision it is given,
// and pushes reach it only through a deployment, so main runs once. Its Check
// and Test jobs always check out that revision and then run their command,
// and nothing in the gate may fail without failing it.
const GATE_CHECKOUT = "${{ inputs.website_ref }}"
const GATE_JOBS = {
  check: ["Check", "vp run check"],
  test: ["Test", "vp test"],
}
const gateFile = path.basename(CHECK_WORKFLOW)
const gate = workflows.get(gateFile)
if (gate !== undefined) {
  const where = `${workflowDir}/${gateFile}`
  const on = gate.on ?? gate[true] ?? {}
  if (triggersOf(gate).includes("push")) {
    fail(
      where,
      "runs on push as well as from production.yml, so main is checked twice",
    )
  }
  if (on.workflow_call?.inputs?.website_ref?.required !== true) {
    fail(where, "needs a required workflow_call input website_ref")
  }
  const cancel = gate.concurrency?.["cancel-in-progress"]
  if (
    cancel !== false &&
    normalize(cancel) !==
      normalize("${{ github.event_name == 'pull_request' }}")
  ) {
    fail(
      where,
      "may cancel a run a deployment is waiting on; cancel only pull_request runs",
    )
  }
  const gateJobs = jobs.filter((entry) => entry.file === gateFile)
  for (const { job, where: jobWhere, steps } of gateJobs) {
    if (
      steps.some(
        (entry) =>
          uses(entry, "actions/checkout@") &&
          normalize(entry.step.with?.ref) !== normalize(GATE_CHECKOUT),
      )
    ) {
      fail(jobWhere, "checks out something other than inputs.website_ref")
    }
    if (
      job["continue-on-error"] !== undefined ||
      steps.some((entry) => entry.step["continue-on-error"] !== undefined)
    ) {
      fail(jobWhere, "sets continue-on-error, so it can pass after a failure")
    }
  }
  // Steps of the job itself (not inlined from an action) with no if:.
  const required = (entry) =>
    entry.origin.length === 0 && entry.conditions.length === 0
  for (const [id, [name, command]] of Object.entries(GATE_JOBS)) {
    const jobWhere = `${where} jobs.${id}`
    const found = gateJobs.find((entry) => entry.id === id)
    if (found?.job.name !== name) {
      fail(jobWhere, `must be the ${name} job that runs \`${command}\``)
      continue
    }
    if (found.job.if !== undefined) {
      fail(jobWhere, "has an if:, so the gate can pass with it skipped")
    }
    const checkout = found.steps.findIndex(
      (entry) =>
        required(entry) &&
        uses(entry, "actions/checkout@") &&
        normalize(entry.step.with?.ref) === normalize(GATE_CHECKOUT),
    )
    const run = found.steps.findIndex(
      (entry) => required(entry) && runText(entry).trim() === command,
    )
    if (checkout === -1 || run < checkout) {
      fail(
        jobWhere,
        `must check out ${GATE_CHECKOUT} and then run exactly \`${command}\`, both without an if:`,
      )
    }
  }
}

// A trusted verification is an unconditional github-script step that imports
// from a credential-free checkout of the workflow's own commit and calls
// runVerify.
function verifiedBefore(prior) {
  const trustedPaths = prior
    .filter(
      (entry) =>
        uses(entry, "actions/checkout@") &&
        entry.step.with?.ref === TRUSTED_CHECKOUT &&
        entry.step.with?.repository === undefined &&
        entry.step.with?.["persist-credentials"] === false &&
        typeof entry.step.with?.path === "string",
    )
    .map((entry) => entry.step.with.path.replace(/\/$/, ""))
  return prior.some((entry) => {
    const script = String(entry.step.with?.script ?? "")
    return (
      uses(entry, "actions/github-script@") &&
      entry.conditions.length === 0 &&
      entry.step["continue-on-error"] === undefined &&
      /\brunVerify\(/.test(script) &&
      trustedPaths.some((trusted) =>
        script.includes(`/${trusted}/.github/scripts/`),
      )
    )
  })
}

if (failures.size > 0) {
  console.error(
    `Workflow invariants failed (${failures.size}). See .github/WORKFLOWS.md.\n` +
      [...failures].map((failure) => `- ${failure}`).join("\n"),
  )
  process.exit(1)
}

console.log(
  `Checked ${jobs.length} jobs in ${workflows.size} workflows and ${[...actionCache.values()].filter(Boolean).length} local actions`,
)
