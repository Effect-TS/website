// Appends one Markdown table to the job summary from the step's env:
//
//   node .github/scripts/workflow-summary.mjs <section>
//
// Sections: prepare-api, snapshot, publication, deployment, archive,
// production, preview.
// Every value comes from env mapped in the calling step. safe prints anything
// outside a small character set as "invalid" rather than as Markdown.
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

/**
 * @param {string | undefined} value
 * @param {string} [fallback]
 */
export const safe = (value, fallback = "none") => {
  if (!value) {
    return fallback
  }
  return /^[A-Za-z0-9._:+-]{1,160}$/.test(value) ? `\`${value}\`` : "invalid"
}

/** @param {string | undefined} value */
const count = (value) =>
  value !== undefined && /^(0|[1-9][0-9]{0,11})$/.test(value)
    ? Number(value)
    : undefined

/**
 * @param {string} title
 * @param {Array<[string, string]>} rows
 */
const table = (title, rows) =>
  [
    `### ${title}`,
    "",
    "| | |",
    "| --- | --- |",
    ...rows.map(([name, value]) => `| ${name} | ${value} |`),
    "",
    "",
  ].join("\n")

/**
 * A publish step's result. Skipped means an earlier step failed, since the
 * step has no condition of its own.
 * @param {string | undefined} outcome
 * @param {string} success
 */
const result = (outcome, success) => {
  if (outcome === "success") {
    return success
  }
  if (!outcome || outcome === "skipped") {
    return "not published, an earlier step failed"
  }
  return `publish ${safe(outcome)}`
}

/** @param {NodeJS.ProcessEnv} env */
const compiled = (env) => {
  if (env.COMPILE !== "true") {
    return "not requested"
  }
  if (!env.DATASET) {
    return "not compiled"
  }
  const parts = [`dataset ${safe(env.DATASET)}`]
  const modules = count(env.MODULES)
  const hits = count(env.HITS)
  if (modules !== undefined && hits !== undefined && hits <= modules) {
    parts.push(`${modules} modules: ${hits} hits, ${modules - hits} misses`)
  }
  const written = count(env.WRITTEN)
  if (written !== undefined) {
    parts.push(`${written} bytes written`)
  }
  const elapsed = count(env.ELAPSED_MS)
  if (elapsed !== undefined) {
    parts.push(`${(elapsed / 1000).toFixed(3)}s`)
  }
  return parts.join(", ")
}

// A restore-keys match is the full cache key of another snapshot, longer than
// safe allows, so only its snapshot tag is shown once the whole key checks out.
const COMPILED_KEY =
  /^compiled-api-v3-[A-Za-z]+-[0-9a-f]{64}-(api-reference-[0-9a-f]{64})$/

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {Record<string, string>} outcomes
 */
const compiledCache = (env, outcomes) => {
  let restore
  if (!env.CACHE_OUTCOME || env.CACHE_OUTCOME === "skipped") {
    restore = "skipped"
  } else if (env.CACHE_OUTCOME !== "success") {
    restore = `restore ${safe(env.CACHE_OUTCOME)}`
  } else if (env.CACHE_HIT === "true") {
    restore = "exact"
  } else if (env.CACHE_MATCHED_KEY) {
    const tag = COMPILED_KEY.exec(env.CACHE_MATCHED_KEY)?.[1]
    restore = `prefix ${tag ? `from ${safe(tag)}` : "invalid"}, ${outcomes.compile === "success" ? "pruned" : "not pruned"}`
  } else {
    restore = "miss"
  }
  if (env.SAVE_OUTCOME === "success") {
    return `${restore}; saved`
  }
  if (!env.SAVE_OUTCOME || env.SAVE_OUTCOME === "skipped") {
    return `${restore}; not saved`
  }
  return `${restore}; save ${safe(env.SAVE_OUTCOME)}`
}

/**
 * A step outcome, or "not run" when the step never ran.
 * @param {string | undefined} value
 */
const outcome = (value) => safe(value, "not run")

/**
 * A snapshot tag, printed only when well formed.
 * @param {string | undefined} value
 */
const snapshotTag = (value) =>
  value && /^api-reference-[0-9a-f]{64}$/.test(value) ? `\`${value}\`` : "none"

/** @param {string | undefined} value */
const isRevision = (value) =>
  value !== undefined && /^[0-9a-f]{40}$/.test(value)

const SEARCH_SCOPES = ["markdown", "api-reference", "all"]

/** @type {Record<string, (env: NodeJS.ProcessEnv) => string>} */
export const sections = {
  // OUTCOMES lists `step=outcome` pairs separated by whitespace.
  "prepare-api": (env) => {
    let source =
      env.SOURCE === "snapshot"
        ? `restored snapshot ${safe(env.TAG)}`
        : env.SOURCE === "generated"
          ? "generated from source"
          : "not identified"
    if (env.RESTORE_MISMATCH === "true") {
      source += " (active snapshot used another generator)"
    }
    /** @type {Record<string, string>} */
    const outcomes = {}
    /** @type {Array<string>} */
    const skipped = []
    /** @type {Array<string>} */
    const failed = []
    for (const entry of (env.OUTCOMES ?? "").split(/\s+/).filter(Boolean)) {
      const [step, outcome = ""] = entry.split("=")
      outcomes[step] = outcome
      if (!outcome || outcome === "skipped") {
        skipped.push(step)
      } else if (outcome !== "success") {
        failed.push(step)
      }
    }
    return table(`API reference (${safe(env.MODE)})`, [
      ["Source", source],
      ["Snapshot ID", safe(env.SNAPSHOT_ID)],
      ["Effect v3", `${safe(env.V3_RELEASE)} at ${safe(env.V3_REVISION)}`],
      ["Effect v4", `${safe(env.V4_RELEASE)} at ${safe(env.V4_REVISION)}`],
      ["Generator", safe(env.GENERATOR)],
      ["Compiler", safe(env.COMPILER)],
      ["Compiled", compiled(env)],
      ["Compiled cache", compiledCache(env, outcomes)],
      ["Skipped steps", skipped.join(" ") || "none"],
      ["Failed steps", failed.join(" ") || "none"],
    ])
  },

  // ACTIVE_FILE is the `snapshot active` output; it is missing when that
  // command did not run.
  snapshot: (env) => {
    const active =
      env.ACTIVE_FILE && existsSync(env.ACTIVE_FILE)
        ? /^source=(.*)$/m.exec(readFileSync(env.ACTIVE_FILE, "utf8"))?.[1]
        : undefined
    return table("API reference snapshot", [
      ["Snapshot", safe(env.TAG)],
      [
        "Release",
        env.PUBLISHED === "true"
          ? "existing release, deploy it again without publishing"
          : "new release, publish it then deploy",
      ],
      [
        "Pairing",
        env.BASE
          ? `${safe(env.EVENT_CHANNEL)} dispatch paired with active snapshot ${safe(env.BASE)}`
          : "none, both revisions requested",
      ],
      ["Effect v3", safe(env.V3_REVISION)],
      ["Effect v4", safe(env.V4_REVISION)],
      ["Generator", safe(env.GENERATOR)],
      ["Active snapshot source", safe(active, "unknown")],
      ["Marker check", safe(env.MARKER)],
    ])
  },

  publication: (env) =>
    table("API reference publication", [
      ["Snapshot", safe(env.TAG)],
      ["Result", result(env.OUTCOME, "published new release")],
    ]),

  deployment: (env) =>
    table("Production deployment", [
      ["Website revision", `${safe(env.REVISION)} on main`],
    ]),

  // publish-render returns the same ID whether it uploaded the render or
  // found it already published.
  archive: (env) =>
    table("Historical API reference", [
      ["Requested", `${safe(env.RELEASE)} from ${safe(env.SNAPSHOT)}`],
      [
        "Channel",
        safe(
          /^\d+\./.test(env.RELEASE ?? "")
            ? `v${env.RELEASE?.split(".")[0]}`
            : "",
        ),
      ],
      ["Render", safe(env.RENDER)],
      ["Result", result(env.OUTCOME, "published or already present")],
    ]),

  // The retry command is printed only for a well-formed revision and scope.
  production: (env) => {
    const mode =
      env.PLAN_OUTCOME !== "success"
        ? "not planned"
        : env.DEPLOY_PLANNED !== "true"
          ? "search-only retry"
          : env.PINNED
            ? "pinned snapshot deploy"
            : env.FORCE === "true"
              ? "full rebuild"
              : "deploy"
    const cache =
      env.FORCE === "true"
        ? "discarded"
        : env.CACHE_OUTCOME !== "success"
          ? "not restored"
          : env.CACHE_HIT === "true"
            ? "exact match"
            : env.CACHE_MATCHED === "true"
              ? "earlier revision"
              : "miss"
    const build =
      env.BUILT === "true"
        ? "built"
        : env.BUILT === "false"
          ? "skipped, deployment unchanged"
          : "not deployed"
    const scope = SEARCH_SCOPES.includes(env.SEARCH_SCOPE ?? "")
      ? env.SEARCH_SCOPE
      : undefined
    let markdown = table(`Production ${mode}`, [
      ["Website commit", safe(env.WEBSITE_REVISION)],
      [
        "Active snapshot before",
        `${snapshotTag(env.PRIOR_TAG)} (${safe(env.PRIOR_SOURCE, "unknown")})`,
      ],
      ["Target snapshot", snapshotTag(env.TARGET_TAG)],
      ["Astro cache", `${cache}; save ${outcome(env.CACHE_SAVE_OUTCOME)}`],
      ["Website build", `${build}; deploy ${outcome(env.DEPLOY_OUTCOME)}`],
      ["API channels", outcome(env.CHANNELS_OUTCOME)],
      ["Marker write", outcome(env.RECORD_OUTCOME)],
      [
        "Search",
        env.SEARCH_SCOPE
          ? `${safe(scope)}, ${outcome(env.SEARCH_OUTCOME)}`
          : "not planned",
      ],
    ])
    if (env.SEARCH_OUTCOME === "failure") {
      markdown +=
        scope && isRevision(env.WEBSITE_REVISION)
          ? [
              "Search is out of date. Retry it without redeploying:",
              "",
              `    gh workflow run production.yml --ref main -f search_only_revision=${env.WEBSITE_REVISION} -f mixedbread_scope=${scope}`,
              "",
              "",
            ].join("\n")
          : "Search is out of date. See the search step log for the retry.\n\n"
    }
    return markdown
  },

  // DIST_DIR exists only when the deploy built the website.
  preview: (env) => {
    const api = /^api-reference-[0-9a-f]{64}$/.test(env.API_TAG ?? "")
      ? `active snapshot ${snapshotTag(env.API_TAG)}`
      : env.API_SOURCE === "generated"
        ? "generated from source"
        : "not prepared"
    const cache =
      env.CACHE_OUTCOME === "skipped"
        ? "not restored (generated API data)"
        : env.CACHE_OUTCOME !== "success"
          ? "not restored"
          : env.CACHE_HIT === "true"
            ? "production cache for the base commit"
            : env.CACHE_MATCHED === "true"
              ? "production cache for an earlier commit"
              : "miss"
    const build =
      env.DEPLOY_OUTCOME !== "success"
        ? `deploy ${outcome(env.DEPLOY_OUTCOME)}`
        : env.DIST_DIR && existsSync(env.DIST_DIR)
          ? "built and deployed"
          : "skipped, deployment unchanged"
    const search =
      env.SEARCH_CHANGED === "true"
        ? "preview store for changed content"
        : env.SEARCH_CHANGED === "false"
          ? "production store, content unchanged"
          : "not detected"
    const number = count(env.PULL_REQUEST)
    return table(`Preview for PR #${number ?? "unknown"} (${safe(env.MODE)})`, [
      ["Website commit", `${safe(env.HEAD_SHA)} on base ${safe(env.BASE_SHA)}`],
      ["API reference", api],
      ["Astro cache", cache],
      ["Website build", build],
      ["Search", search],
    ])
  },
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const name = process.argv[2] ?? ""
  const render = Object.hasOwn(sections, name) ? sections[name] : undefined
  if (!render) {
    console.error(
      `usage: workflow-summary.mjs <${Object.keys(sections).join("|")}>`,
    )
    process.exit(2)
  }
  const markdown = render(process.env)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown)
  } else {
    process.stdout.write(markdown)
  }
}
