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
  const publishesApiReference = steps.some((entry) =>
    /api-reference\s+(publish-render|snapshot\s+publish)\b/.test(
      runText(entry),
    ),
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
    const concurrency = job.concurrency ?? workflow.concurrency
    if (
      concurrency?.group !== "production" ||
      concurrency["cancel-in-progress"] !== false
    ) {
      fail(
        where,
        "deploys --stage prod without concurrency { group: production, cancel-in-progress: false }",
      )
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
  }

  // 7. Snapshots publish in the publish-api-reference group; rendered pages
  // publish from Production, on main.
  if (publishesApiReference) {
    const snapshotPublish = steps.some((entry) =>
      /api-reference\s+snapshot\s+publish\b/.test(runText(entry)),
    )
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
