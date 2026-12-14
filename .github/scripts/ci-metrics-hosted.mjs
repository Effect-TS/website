// Summarize hosted GitHub Actions timings from recent successful runs.
// Read-only: lists runs and jobs through `gh api` and never starts anything.
//
//   node .github/scripts/ci-metrics-hosted.mjs [--runs 20] [--logs 0] [--repo owner/name] [--json] [workflow.yml ...]
//
// --logs N also downloads the job logs of the N most recent runs and times
// each `Run ...` group, which shows the steps inside composite actions that
// the jobs API reports as one step, plus the Astro incremental build reuse.
// Each sampled log also reports whether the API reference was restored from
// a snapshot or generated, read from the `source=` output that
// prepare-api's identify step prints. Without a log there is no evidence of
// the source, so jobs are never split by it.
//
// Job time is started_at → completed_at of the latest attempt; queue is the
// job's created_at → started_at. Run wall time (created → updated) is not
// used because reruns and approval waits stretch it arbitrarily.
//
// Any failed API call is reported in the output and on stderr, and makes the
// script exit non-zero, so a partial sample is never mistaken for a full one.
import { execFileSync } from "node:child_process"
import { readdirSync } from "node:fs"

const fail = (message) => {
  console.error(`ci-metrics-hosted: ${message}`)
  process.exit(2)
}
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  if (index === -1) {
    return fallback
  }
  const value = args[index + 1]
  if (value === undefined || value.startsWith("--")) {
    fail(`${name} needs a value`)
  }
  args.splice(index, 2)
  return value
}
const integer = (name, fallback, min, max) => {
  const text = option(name, fallback)
  const value = Number(text)
  if (!/^\d+$/.test(text) || value < min || value > max) {
    fail(`${name} must be an integer from ${min} to ${max}, got ${text}`)
  }
  return value
}
const json = args.includes("--json")
// The runs endpoint returns at most 100 per page and this script reads one page.
const runs = integer("--runs", "20", 1, 100)
const logs = integer("--logs", "0", 0, 100)
const repo = option("--repo", "Effect-TS/website")
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  fail(`--repo must be owner/name, got ${repo}`)
}
const unknown = args.filter((arg) => arg.startsWith("--") && arg !== "--json")
if (unknown.length > 0) {
  fail(`unknown option ${unknown.join(", ")}`)
}
const files = args.filter((arg) => !arg.startsWith("--"))
const workflows =
  files.length > 0
    ? files
    : readdirSync(".github/workflows").filter((name) => name.endsWith(".yml"))

const errors = []
const ghRaw = (endpoint, extra = []) => {
  try {
    return {
      text: execFileSync("gh", ["api", ...extra, endpoint], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 1 << 28,
      }),
    }
  } catch (error) {
    const message = String(error.stderr || error.message).trim()
    errors.push(`${endpoint}: ${message}`)
    return { error: message }
  }
}
const gh = (endpoint) => {
  const result = ghRaw(endpoint)
  if (result.error !== undefined) {
    return result
  }
  try {
    return { value: JSON.parse(result.text) }
  } catch (error) {
    const message = `invalid JSON: ${error.message}`
    errors.push(`${endpoint}: ${message}`)
    return { error: message }
  }
}
// Preview job names carry the PR number and SHA.
const jobKey = (job) =>
  job.name.replace(/#\d+/g, "#N").replace(/ at [0-9a-f]{40}/g, "")

const seconds = (from, to) => {
  const value = (Date.parse(to) - Date.parse(from)) / 1000
  return Number.isFinite(value) && value >= 0 ? value : undefined
}
// Time every `##[group]Run` section until the next one starts, named by the
// step's display name when the log gives one.
const ansi = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g")
const parseLog = (text) => {
  const sections = []
  const sources = new Set()
  let display
  for (const line of text.split("\n")) {
    const match = /^(\S+Z) (.*)$/.exec(line.replace(ansi, "").trimEnd())
    if (!match) {
      continue
    }
    const [, time, message] = match
    const start = /##\[start-action display=([^;\]]+)/.exec(message)
    if (start) {
      display = start[1]
    }
    const group = /^##\[group\]Run (.*)$/.exec(message)
    if (group) {
      sections.push({ name: (display ?? group[1]).slice(0, 70), time })
      display = undefined
    }
    const source = /^source=(generated|snapshot)$/.exec(message)
    if (source) {
      sources.add(source[1])
    }
    const reuse = /\[incremental-build\] (reused \d+ of \d+[^.]*)/.exec(message)
    if (reuse && sections.length > 0) {
      sections.at(-1).note = reuse[1]
    }
    if (sections.length > 0) {
      sections.at(-1).end = time
    }
  }
  return {
    // A job that prints both sources is ambiguous, so it gets no label.
    apiReference: sources.size === 1 ? [...sources][0] : undefined,
    sections: sections.map((section) => ({
      name: section.name,
      seconds: seconds(section.time, section.end ?? section.time),
      note: section.note,
    })),
  }
}
const quantile = (sorted, q) =>
  sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
const summary = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (sorted.length === 0) {
    return undefined
  }
  return {
    n: sorted.length,
    median: Math.round(quantile(sorted, 0.5)),
    p90: Math.round(quantile(sorted, 0.9)),
    max: Math.round(sorted.at(-1)),
  }
}

const report = []
for (const workflow of workflows) {
  const listed = gh(
    `repos/${repo}/actions/workflows/${workflow}/runs?status=success&per_page=${runs}`,
  )
  if (listed.error !== undefined) {
    report.push({ workflow, unavailable: listed.error })
    continue
  }
  if (!Array.isArray(listed.value?.workflow_runs)) {
    errors.push(`${workflow}: response has no workflow_runs`)
    report.push({ workflow, unavailable: "response has no workflow_runs" })
    continue
  }
  const workflowRuns = listed.value.workflow_runs
  const jobs = new Map()
  const events = new Map()
  const failedRuns = []
  for (const [index, run] of workflowRuns.entries()) {
    const detail = gh(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`)
    if (detail.error !== undefined) {
      failedRuns.push(run.id)
      continue
    }
    if (!Array.isArray(detail.value?.jobs)) {
      errors.push(`run ${run.id}: response has no jobs`)
      failedRuns.push(run.id)
      continue
    }
    if (detail.value.total_count > detail.value.jobs.length) {
      errors.push(`run ${run.id}: only the first 100 jobs were read`)
    }
    events.set(run.event, (events.get(run.event) ?? 0) + 1)
    for (const job of detail.value.jobs) {
      const total = seconds(job.started_at, job.completed_at)
      if (job.conclusion !== "success" || total === undefined) {
        continue
      }
      const name = jobKey(job)
      const entry = jobs.get(name) ?? {
        total: [],
        queue: [],
        steps: new Map(),
      }
      entry.total.push(total)
      const queue = seconds(job.created_at, job.started_at)
      if (queue !== undefined) {
        entry.queue.push(queue)
      }
      for (const step of job.steps ?? []) {
        const time = seconds(step.started_at, step.completed_at)
        if (step.conclusion !== "success" || time === undefined) {
          continue
        }
        const values = entry.steps.get(step.name) ?? []
        values.push(time)
        entry.steps.set(step.name, values)
      }
      if (index < logs) {
        entry.logs ??= []
        const log = ghRaw(`repos/${repo}/actions/jobs/${job.id}/logs`, [
          "--allow-escape-sequences",
        ])
        if (log.error !== undefined) {
          entry.logs.push({ run: run.id, unavailable: log.error })
        } else {
          const parsed = parseLog(log.text)
          entry.logs.push({
            run: run.id,
            apiReference: parsed.apiReference,
            sections: parsed.sections.filter(
              (section) => section.seconds >= 2 || section.note,
            ),
          })
        }
      }
      jobs.set(name, entry)
    }
  }
  const sampled = workflowRuns.filter((run) => !failedRuns.includes(run.id))
  report.push({
    workflow,
    runs: sampled.length,
    failedRuns,
    from: sampled.at(-1)?.created_at,
    to: sampled[0]?.created_at,
    events: Object.fromEntries(events),
    jobs: [...jobs].map(([name, entry]) => ({
      name,
      total: summary(entry.total),
      queue: summary(entry.queue),
      steps: [...entry.steps]
        .map(([step, values]) => ({ step, ...summary(values) }))
        .filter((step) => step.median >= 2),
      logs: entry.logs,
    })),
  })
}

if (json) {
  console.log(
    JSON.stringify(
      { repo, collectedAt: new Date().toISOString(), errors, report },
      null,
      2,
    ),
  )
} else {
  console.log(
    `# Hosted CI timings for ${repo} (up to ${runs} successful runs per workflow)\n`,
  )
  for (const entry of report) {
    console.log(`## ${entry.workflow}\n`)
    if (entry.unavailable) {
      console.log(`Unavailable: ${entry.unavailable}\n`)
      continue
    }
    const failed =
      entry.failedRuns.length > 0
        ? `, ${entry.failedRuns.length} runs skipped because their jobs could not be read (${entry.failedRuns.join(", ")})`
        : ""
    console.log(
      `${entry.runs} runs, ${entry.from} → ${entry.to}, events ${JSON.stringify(entry.events)}${failed}\n`,
    )
    for (const job of entry.jobs) {
      const queue = job.queue ? `, queue median ${job.queue.median}s` : ""
      console.log(
        `- ${job.name}: n=${job.total.n} median ${job.total.median}s, p90 ${job.total.p90}s, max ${job.total.max}s${queue}`,
      )
      for (const step of job.steps) {
        console.log(
          `  - ${step.step}: median ${step.median}s, p90 ${step.p90}s`,
        )
      }
      for (const sample of job.logs ?? []) {
        if (sample.unavailable) {
          console.log(
            `  - log of run ${sample.run} unavailable: ${sample.unavailable}`,
          )
          continue
        }
        const source = sample.apiReference
          ? ` (API reference ${sample.apiReference})`
          : ""
        console.log(`  - log sections of run ${sample.run}${source}:`)
        for (const section of sample.sections) {
          const note = section.note ? ` (${section.note})` : ""
          const time =
            section.seconds === undefined ? "?" : `${section.seconds}s`
          console.log(`    - ${section.name}: ${time}${note}`)
        }
      }
    }
    console.log()
  }
}

if (errors.length > 0) {
  console.error(`ci-metrics-hosted: ${errors.length} API calls failed:`)
  for (const error of errors) {
    console.error(`  - ${error}`)
  }
  process.exitCode = 1
}
