// Direct YAML invariant checks for .github/workflows and local actions.
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const MAIN = "github.ref == 'refs/heads/main'"
const WREF = "inputs.website_ref"
const PREF = "inputs.website_ref || github.sha"
const WF_SHA = "github.workflow_sha"
const PR_SHA = "github.event.pull_request.head.sha"
const PROD_WF = "./.github/workflows/production.yml"
const QUEUED = new Set(["production", "publish-api-reference", "api-archive"])
const LOCAL = ["./.github/actions/setup", "./.github/actions/prepare-api"]
const WRITE_ALLOW = new Set([
  "publish.yml publish-snapshot contents",
  "preview.yml deploy pull-requests",
  "production.yml deploy deployments",
  "publish.yml deploy-production deployments",
  "publish.yml dispatch-archive actions",
])
const SETUP_PM =
  "env.NSC_CONTAINER_REGISTRY == '' && github.event_name != 'pull_request_target'"
const PREPARE_SAVE_IF =
  "github.event_name != 'pull_request_target' && (inputs.mode == 'production' || inputs.mode == 'archive') && steps.restore.outputs.restored == 'true' && steps.compile.outcome == 'success' && steps.compiled.outputs.cache-hit != 'true'"
const PUBLISH_DEPLOY_IF =
  "!cancelled() && needs.resolve-snapshot.result == 'success' && (needs.publish-snapshot.result == 'success' || (needs.publish-snapshot.result == 'skipped' && needs.resolve-snapshot.outputs.published == 'true'))"
// Production can fail after recording the marker, and a failed reusable
// workflow passes no outputs on, so archive-targets decides from the marker.
const PUBLISH_ARCHIVE_IF =
  "!cancelled() && needs.resolve-snapshot.result == 'success' && (needs.deploy-production.result == 'success' || needs.deploy-production.result == 'failure')"
const PROD_RESULT = "needs.deploy-production.result"
const PIN = "needs.resolve-snapshot.outputs.website_revision"
const TARGETS_RE = /api-reference\s+snapshot\s+archive-targets\b/
const DEPLOY_RE = /deploy --stage prod\b|"?--stage"?\s+"?prod\b/
const RECORD_RE = /api-reference\s+snapshot\s+record-active\b/
const SYNC_RE = /mixedbread\s+sync\b/
const ARCHIVE_PUBLISH_RE = /api-reference\s+publish-archive\b/
const PROD_VAR_RE =
  /R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)|API_REFERENCE_(REMOTE|BUCKET|JSON_ARCHIVES)/

const expr = (v) =>
  String(v ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1")
const uses = (s, p) => typeof s?.uses === "string" && s.uses.startsWith(p)
const isCo = (s) => uses(s, "actions/checkout@")
const isSave = (s) =>
  uses(s, "actions/cache@") || uses(s, "actions/cache/save@")
const refOf = (s) => expr(s?.with?.ref)
const noCreds = (s) => s?.with?.["persist-credentials"] === false
const hasCoe = (x) => x?.["continue-on-error"] !== undefined
const needs = (j) => (j?.needs ? [j.needs].flat().map(String) : [])
const isProd = (j) => (j?.environment?.name ?? j?.environment) === "Production"
const idxOf = (steps, re) => steps.findIndex((s) => re.test(s?.run ?? ""))
// Same keys with the same values, in any order.
const sameEntries = (actual, expected) =>
  typeof actual === "object" &&
  actual !== null &&
  !Array.isArray(actual) &&
  Object.keys(actual).length === Object.keys(expected).length &&
  Object.entries(expected).every(([k, v]) => actual[k] === v)
// A run script without quoted text that runs nothing, so a command named only
// in an echo or a retry string is not counted as running.
const commandsOf = (run) =>
  String(run ?? "")
    .replace(/^\s*#.*$/gm, "")
    .replace(/"(?:[^"\\`$]|\\.|\$(?!\())*"/g, '""')
    .replace(/'[^']*'/g, "''")
const onOf = (wf) =>
  new Set(
    Array.isArray(wf?.on)
      ? wf.on
      : typeof wf?.on === "string"
        ? [wf.on]
        : Object.keys(wf?.on ?? {}),
  )

export function loadRepository(root = ".") {
  const read = (rel) => parse(readFileSync(path.resolve(root, rel), "utf8"))
  const dir = path.resolve(root, ".github/workflows")
  const wfs = readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
  return {
    workflows: Object.fromEntries(
      wfs.map((f) => [f, read(`.github/workflows/${f}`)]),
    ),
    actions: {
      setup: read(".github/actions/setup/action.yml"),
      "prepare-api": read(".github/actions/prepare-api/action.yml"),
    },
  }
}

export function checkWorkflows({ workflows, actions }) {
  const failures = []
  const at = (loc) => (ok, msg) => {
    if (!ok) {
      failures.push(`${loc}: ${msg}`)
    }
  }
  const checkPerms = (file, scope, perms) => {
    if (perms === undefined || perms === "read-all") {
      return
    }
    const c = at(scope === "*" ? file : `${file} ${scope}`)
    if (typeof perms !== "object" || perms === null) {
      return c(false, `grants ${perms}`)
    }
    for (const [k, v] of Object.entries(perms)) {
      const ok =
        v === "read" ||
        v === "none" ||
        (v === "write" && WRITE_ALLOW.has(`${file} ${scope} ${k}`))
      c(ok, `grants ${k}: ${v}`)
    }
  }
  const checkQ = (c, q) => {
    if (QUEUED.has(q?.group)) {
      c(q["cancel-in-progress"] === false && q.queue === "max", "must queue")
    }
  }

  // All workflows & jobs: permissions allowlist, queues, PR isolation, ownership.
  for (const [file, wf] of Object.entries(workflows)) {
    const wc = at(file)
    const on = onOf(wf)
    const prOnly = on.has("pull_request")
    const isPr =
      prOnly || on.has("pull_request_target") || on.has("workflow_run")
    wc(wf?.permissions !== undefined, "missing permissions")
    checkPerms(file, "*", wf?.permissions)
    checkQ(wc, wf?.concurrency)
    if (on.has("pull_request_target")) {
      wc(file === "preview.yml", "PR target")
    }
    if (prOnly) {
      const sec = new Set(JSON.stringify(wf ?? {}).match(/secrets\.\w+/g) ?? [])
      sec.delete("secrets.GITHUB_TOKEN")
      wc(sec.size === 0, `PR reads ${[...sec].join(", ")}`)
    }
    for (const [id, j] of Object.entries(wf?.jobs ?? {})) {
      const loc = `${file} ${id}`
      const jc = at(loc)
      checkPerms(file, id, j?.permissions)
      checkQ(jc, j?.concurrency)
      const sec = j?.secrets
      if (prOnly) {
        jc(sec !== "inherit" && !Object.keys(sec ?? {}).length, "PR secrets")
      }
      const runs = (j?.steps ?? []).map((x) => x?.run ?? "").join("\n")
      const prodS =
        DEPLOY_RE.test(runs) || RECORD_RE.test(runs) || SYNC_RE.test(runs)
      const pubS = /api-reference\s+snapshot\s+publish\b/.test(runs)
      const renS = /api-reference\s+publish-render\b/.test(runs)
      const archS = ARCHIVE_PUBLISH_RE.test(runs)
      const pRef =
        isProd(j) ||
        j?.uses === PROD_WF ||
        PROD_VAR_RE.test(JSON.stringify(j ?? {}))
      jc(
        !isPr || !(prodS || pubS || renS || archS || pRef),
        "PR touches production",
      )
      jc(!prodS || loc === "production.yml deploy", "prod step misplaced")
      jc(!pubS || loc === "publish.yml publish-snapshot", "publish misplaced")
      jc(!renS || loc === "production.yml deploy", "publish-render misplaced")
      jc(
        !archS || loc === "api-archive.yml archive",
        "publish-archive misplaced",
      )
      jc(
        j?.uses !== PROD_WF || loc === "publish.yml deploy-production",
        "bad call",
      )
    }
  }

  // Composite actions: shell on run steps, no cache writes in pull_request_target.
  const sSteps = actions?.setup?.runs?.steps ?? []
  const nSteps = sSteps.filter((s) => uses(s, "actions/setup-node@"))
  const safeNode = (s) =>
    ["false", SETUP_PM].includes(expr(s.with?.["package-manager-cache"])) &&
    ["", `${SETUP_PM} && 'pnpm' || ''`].includes(expr(s.with?.cache))
  const sc = at("setup")
  sc(!sSteps.some((s) => s?.run && !s.shell), "missing shell")
  sc(!sSteps.some(isSave), "must not save cache")
  sc(nSteps.length > 0 && nSteps.every(safeNode), "setup-node saves PR cache")
  const aSteps = actions?.["prepare-api"]?.runs?.steps ?? []
  const ac = at("prepare-api")
  ac(!aSteps.some((s) => s?.run && !s.shell), "missing shell")
  const saveOk = aSteps
    .filter(isSave)
    .every((s) => expr(s.if) === PREPARE_SAVE_IF)
  ac(saveOk, "unguarded cache save")

  // preview.yml: per-PR lock, runVerify before pinned PR checkout, no cache writes.
  const prev = workflows["preview.yml"]
  const pc = prev?.concurrency
  const pLock =
    String(pc?.group ?? "").includes("pull_request.number") &&
    pc?.["cancel-in-progress"] === true
  at("preview.yml")(pLock, "needs per-PR cancel-in-progress: true")
  for (const [id, j] of Object.entries(prev?.jobs ?? {})) {
    const jc = at(`preview.yml ${id}`)
    const steps = j?.steps ?? []
    const badCache = steps.some(
      (s) => isSave(s) || uses(s, "actions/setup-node@"),
    )
    jc(!badCache, "direct cache or setup-node")
    const badAct = steps.some((s) => uses(s, "./") && !LOCAL.includes(s.uses))
    jc(!badAct, "bad local action")
    if (id !== "deploy") {
      const ok = steps
        .filter(isCo)
        .every((s) => noCreds(s) && [WF_SHA, "main"].includes(refOf(s)))
      jc(ok, "unsafe checkout")
    }
  }
  const ps = prev?.jobs?.deploy?.steps ?? []
  const tIdx = ps.findIndex((s) => isCo(s) && refOf(s) === WF_SHA)
  const t = ps[tIdx]
  const tDir = String(t?.with?.path ?? "").replace(/\/$/, "")
  const vIdx = ps.findIndex(
    (s) =>
      uses(s, "actions/github-script@") &&
      String(s.with?.script ?? "").includes("runVerify("),
  )
  const v = ps[vIdx]
  const prCos = ps.flatMap((s, i) => (i !== tIdx && isCo(s) ? [{ s, i }] : []))
  const pd = at("preview.yml deploy")
  const tOk =
    t &&
    t.if === undefined &&
    !hasCoe(t) &&
    !t.with?.repository &&
    tDir &&
    noCreds(t)
  const vOk =
    v &&
    vIdx > tIdx &&
    v.if === undefined &&
    !hasCoe(v) &&
    String(v.with?.script).includes(`/${tDir}/.github/scripts/`)
  const prOk =
    prCos.length > 0 &&
    prCos.every((x) => x.i > vIdx && refOf(x.s) === PR_SHA && noCreds(x.s))
  pd(tOk, "invalid trusted checkout")
  pd(vOk, "unconditional runVerify required")
  pd(prOk, "PR checkout needs runVerify, head.sha, no creds")

  // check.yml: exact-SHA Check and Test gate.
  const gate = workflows["check.yml"]
  const gCancel = gate?.concurrency?.["cancel-in-progress"]
  const wref = gate?.on?.workflow_call?.inputs?.website_ref
  const gc = at("check.yml")
  gc(!onOf(gate).has("push"), "must not run on push")
  gc(wref?.required === true, "website_ref required")
  const prOnlyCancel =
    gCancel === false || expr(gCancel) === "github.event_name == 'pull_request'"
  gc(prOnlyCancel, "PR-only cancel")
  gc(gate?.jobs?.check && gate?.jobs?.test, "missing check or test job")
  for (const [id, j] of Object.entries(gate?.jobs ?? {})) {
    const jc = at(`check.yml ${id}`)
    const steps = j?.steps ?? []
    jc(!steps.some((s) => isCo(s) && refOf(s) !== WREF), "bad checkout ref")
    jc(!hasCoe(j) && !steps.some(hasCoe), "no continue-on-error")
    if (id !== "check" && id !== "test") {
      continue
    }
    const co = steps.findIndex(
      (s) => s?.if === undefined && isCo(s) && refOf(s) === WREF,
    )
    const ran =
      co !== -1 &&
      steps.some((s, i) => i > co && s?.if === undefined && s?.run?.trim())
    jc(j.if === undefined, "no job-level if")
    jc(ran, "checkout then run")
    jc(idxOf(steps, /\|\|\s*true\b/) === -1, "no || true")
  }

  // production.yml: main check gate, Production lock, deploy -> marker -> sync.
  const prod = workflows["production.yml"]
  const chk = prod?.jobs?.check
  const dep = prod?.jobs?.deploy
  const ds = dep?.steps ?? []
  const coRef = refOf(ds.find(isCo))
  const rev =
    coRef === "env.WEBSITE_REVISION" ? expr(dep?.env?.WEBSITE_REVISION) : coRef
  const dIdx = idxOf(ds, DEPLOY_RE)
  const rIdx = idxOf(ds, RECORD_RE)
  const sIdx = idxOf(ds, SYNC_RE)
  const rec = ds[rIdx]
  const dId = ds[dIdx]?.id
  const d = at("production.yml deploy")
  const dQueue = (dep?.concurrency ?? prod?.concurrency)?.group
  d(isProd(dep), "needs Production env")
  d(dQueue === "production", "bad queue")
  const chkOk =
    needs(dep).includes("check") &&
    chk?.uses === "./.github/workflows/check.yml" &&
    expr(chk?.if) === MAIN
  d(chkOk, "needs main-only check.yml")
  d(!dep?.if || expr(dep.if) === "needs.check.result == 'success'", "bad if")
  d(expr(chk?.with?.website_ref) === PREF && rev === PREF, "ref mismatch")
  const mainOk = dIdx !== -1 && idxOf(ds.slice(0, dIdx), /origin\/main/) !== -1
  d(mainOk, "check origin/main before deploy")
  const recIf = `steps.plan.outputs.record_active == 'true' && steps.${dId}.outcome == 'success'`
  d(dIdx !== -1 && rIdx > dIdx && dId && expr(rec?.if) === recIf, "bad marker")
  d(!hasCoe(rec), "record-active no continue-on-error")
  d(rIdx !== -1 && sIdx > rIdx, "mixedbread sync must follow record-active")

  // publish.yml: queued lock, main-only snapshot, exact deploy-production gate.
  const pub = workflows["publish.yml"]
  const snap = pub?.jobs?.["publish-snapshot"]
  const pDep = pub?.jobs?.["deploy-production"]
  const p = at("publish.yml")
  p(pub?.concurrency?.group === "publish-api-reference", "needs publish queue")
  p(expr(pub?.jobs?.["resolve-snapshot"]?.if) === MAIN, "resolve needs main")
  const snapIf = `${MAIN} && needs.resolve-snapshot.outputs.published != 'true'`
  const snapOk =
    needs(snap).includes("resolve-snapshot") && expr(snap?.if) === snapIf
  p(snapOk, "publish-snapshot needs resolve-snapshot and main")
  const pn = needs(pDep)
  const depOk =
    pn.includes("resolve-snapshot") &&
    pn.includes("publish-snapshot") &&
    pDep?.uses === PROD_WF &&
    expr(pDep?.if) === PUBLISH_DEPLOY_IF
  p(depOk, "deploy-production condition or target invalid")
  // Archives start only after the production call finished, from the pinned
  // commit, with the token alone. WRITE_ALLOW keeps actions: write, which
  // dispatching needs, to this job. archive-targets checks the marker and
  // decides; bash only passes its validated outputs on.
  const pArch = pub?.jobs?.["dispatch-archive"]
  const pa = at("publish.yml dispatch-archive")
  const paSteps = pArch?.steps ?? []
  const paRuns = paSteps.map((x) => x?.run ?? "").join("\n")
  pa(
    needs(pArch).includes("deploy-production") &&
      needs(pArch).includes("resolve-snapshot") &&
      expr(pArch?.if) === PUBLISH_ARCHIVE_IF,
    "must follow a finished deploy-production",
  )
  pa(
    sameEntries(pArch?.permissions, {
      actions: "write",
      contents: "read",
      deployments: "read",
    }),
    "needs exactly actions: write, contents: read, deployments: read",
  )
  const paCos = paSteps.filter(isCo)
  pa(
    paCos.length > 0 && paCos.every((x) => noCreds(x) && refOf(x) === PIN),
    "checkout must pin website_revision without credentials",
  )
  const secretsIn = (v) =>
    (JSON.stringify(v ?? {}).match(/secrets\.\w+/g) ?? []).filter(
      (x) => x !== "secrets.GITHUB_TOKEN",
    )
  // A job that calls a workflow could pass secrets: inherit.
  pa(
    pArch?.uses === undefined &&
      pArch?.secrets === undefined &&
      secretsIn(pArch).length === 0,
    "no secrets",
  )
  // archive-targets learns the production result, so a failed call that
  // recorded the marker still archives and one that did not archives nothing.
  const targetsIdx = paSteps.findIndex((x) => TARGETS_RE.test(x?.run ?? ""))
  const targets = paSteps[targetsIdx]
  const tId = targets?.id
  const resultVar = Object.entries(targets?.env ?? {}).find(
    ([, v]) => expr(v) === PROD_RESULT,
  )?.[0]
  pa(
    targets !== undefined &&
      !hasCoe(targets) &&
      resultVar !== undefined &&
      new RegExp(`--production-result\\s+"\\$${resultVar}"`).test(targets.run),
    "archive-targets must get the production result",
  )
  // Exactly one command runs gh workflow run, on api-archive.yml with
  // if_absent=true, and its env holds only the token and archive-targets
  // outputs, whatever their names. Text in quotes, such as a retry command
  // in an echo, runs nothing, and eval could run it anyway.
  const dispatches = paSteps.flatMap((x, i) =>
    /gh\s+workflow\s+run\b/.test(commandsOf(x?.run)) ? [{ x, i }] : [],
  )
  const dispatch = dispatches[0]?.x
  const sources = Object.values(dispatch?.env ?? {}).map(expr)
  const allowed = new Set([
    "github.token",
    ...["recorded", "previous", "v3", "v4"].map(
      (k) => `steps.${tId}.outputs.${k}`,
    ),
  ])
  pa(
    targetsIdx !== -1 &&
      tId &&
      dispatches.length === 1 &&
      dispatches[0].i > targetsIdx &&
      commandsOf(dispatch.run).match(/gh\s+workflow\s+run\b/g).length === 1 &&
      sources.every((v) => allowed.has(v)) &&
      ["previous", "v3", "v4"].every((k) =>
        sources.includes(`steps.${tId}.outputs.${k}`),
      ) &&
      !/\$\{\{/.test(dispatch?.run ?? "") &&
      /gh\s+workflow\s+run\s+api-archive\.yml\b/.test(
        commandsOf(dispatch?.run),
      ) &&
      /(?:^|\s)if_absent=true\b/.test(dispatch?.run ?? "") &&
      !/if_absent=(?!true\b)/.test(dispatch?.run ?? "") &&
      !/\beval\b/.test(paRuns) &&
      !/replace_dataset/.test(paRuns),
    "must dispatch archive-targets results with if_absent",
  )
  pa(!/\bjq\b|fromJSON/.test(JSON.stringify(pArch ?? {})), "parses JSON")

  // api-archive.yml: manual main-only Production job, isolated archive mode.
  const arch = workflows["api-archive.yml"]
  const aJob = arch?.jobs?.archive
  const a = at("api-archive.yml")
  a([...onOf(arch)].join() === "workflow_dispatch", "workflow_dispatch only")
  a(arch?.concurrency?.group === "api-archive", "needs api-archive queue")
  const ifAbsent = arch?.on?.workflow_dispatch?.inputs?.if_absent
  a(
    ifAbsent?.type === "boolean" && ifAbsent?.default === false,
    "if_absent must default to false",
  )
  a(isProd(aJob), "archive needs Production env")
  a(expr(aJob?.if) === MAIN, "archive needs main")
  const aPrep = aJob?.steps?.find((s) => s.uses === LOCAL[1])
  a(aPrep?.with?.mode === "archive", "archive needs prepare-api mode: archive")
  a((aJob?.steps ?? []).filter(isCo).every(noCreds), "archive checkout creds")
  // Export and checks run without R2 credentials. Only publishing sees them.
  const hasR2 = (v) => /secrets\.R2_/.test(JSON.stringify(v ?? {}))
  const r2Steps = (aJob?.steps ?? []).filter(hasR2)
  a(
    !hasR2(aJob?.env) &&
      r2Steps.length === 1 &&
      ARCHIVE_PUBLISH_RE.test(r2Steps[0]?.run ?? ""),
    "archive R2 credentials outside publish-archive step",
  )
  a(/--if-absent\b/.test(r2Steps[0]?.run ?? ""), "archive ignores if_absent")

  return failures
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const repo = loadRepository(process.argv[2] ?? ".")
  const failures = checkWorkflows(repo)
  if (failures.length > 0) {
    console.error(
      `Workflow invariants failed (${failures.length}).\n${failures.map((f) => `- ${f}`).join("\n")}`,
    )
    process.exit(1)
  }
  console.log(
    `Checked ${Object.keys(repo.workflows).length} workflows and ${Object.keys(repo.actions).length} local actions`,
  )
}
