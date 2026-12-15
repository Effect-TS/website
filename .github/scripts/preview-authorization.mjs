// Trusted preview authorization for .github/workflows/preview.yml.
//
// The workflow loads this file from the commit its own definition came from
// (`github.workflow_sha` on main), before any pull request code is checked
// out. It has no dependencies, so it runs before `pnpm install`, and it takes
// the GitHub client as an argument, so tests can replace it.

/** Branch that previews deploy from. */
export const BASE_BRANCH = "main"

/** Environment whose required reviewers approve untrusted previews. */
export const APPROVAL_ENVIRONMENT = "fork"

/** The Janitor app's immutable user ID, trusted like a writer. */
export const JANITOR_USER_ID = 349016676

const WRITE_PERMISSIONS = new Set(["write", "maintain", "admin"])

/** Alchemy stage of a pull request's preview. */
export const previewStage = (number) => {
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error(`Invalid pull request number: ${String(number)}`)
  }
  return `pr-${number}`
}

/** The response data, or undefined when GitHub answers 404. */
const notFound = async (request) => {
  try {
    return (await request()).data
  } catch (error) {
    if (error?.status === 404) {
      return undefined
    }
    throw error
  }
}

/** True when the pull request's head lives in this repository. */
export const isSameRepository = (pr, repository) =>
  pr.head.repo?.full_name === `${repository.owner}/${repository.repo}`

/**
 * True when the environment pauses jobs for a reviewer. GitHub creates a
 * missing environment without reviewers, and such an environment lets the
 * job run unapproved, so a missing environment is not protected either.
 */
export const requiresReviewers = (environment) =>
  Boolean(
    environment?.protection_rules?.some(
      (rule) =>
        rule.type === "required_reviewers" && rule.reviewers?.length > 0,
    ),
  )

/**
 * Decides how a pull request previews: `trusted` deploys now, `fork` waits
 * for an approval on the `fork` environment, and `skip` does not deploy.
 * Resolves to `{ mode, reason }`.
 */
export const authorize = async ({ github, repository, pr }) => {
  if (pr.base.ref !== BASE_BRANCH) {
    return {
      mode: "skip",
      reason: `targets ${pr.base.ref}, not ${BASE_BRANCH}`,
    }
  }
  if (isSameRepository(pr, repository)) {
    if (pr.user.id === JANITOR_USER_ID) {
      return { mode: "trusted", reason: "opened by the Janitor app" }
    }
    const level = await notFound(() =>
      github.rest.repos.getCollaboratorPermissionLevel({
        ...repository,
        username: pr.user.login,
      }),
    )
    const permission = level?.permission ?? "none"
    if (WRITE_PERMISSIONS.has(permission)) {
      return { mode: "trusted", reason: `author has ${permission} permission` }
    }
  }
  const environment = await notFound(() =>
    github.rest.repos.getEnvironment({
      ...repository,
      environment_name: APPROVAL_ENVIRONMENT,
    }),
  )
  if (!requiresReviewers(environment)) {
    return {
      mode: "skip",
      reason: `environment "${APPROVAL_ENVIRONMENT}" is missing or has no required reviewers`,
    }
  }
  return {
    mode: "fork",
    reason: `waiting for a reviewer of environment "${APPROVAL_ENVIRONMENT}" to approve ${pr.head.sha}`,
  }
}

/**
 * Whether this workflow run has an approval for the `fork` environment and
 * no rejection. Reviews accumulate across attempts of a run.
 */
export const approvalOf = (reviews) => {
  const relevant = reviews.filter((review) =>
    review.environments?.some(
      (environment) => environment.name === APPROVAL_ENVIRONMENT,
    ),
  )
  if (relevant.some((review) => review.state !== "approved")) {
    return "rejected"
  }
  return relevant.length > 0 ? "approved" : "missing"
}

/**
 * Checks, right before pull request code runs, that the run still deploys
 * what was authorized. A rerun reuses the earlier `authorize` result, and
 * closing, retargeting or rerunning after close starts no new run, so this
 * reads the live pull request instead of the event. Resolves to
 * `{ ok, reason }`.
 */
export const verify = async ({ github, repository, event, mode, runId }) => {
  if (mode !== "trusted" && mode !== "fork") {
    return { ok: false, reason: `unknown authorization mode "${mode}"` }
  }
  const { data: pr } = await github.rest.pulls.get({
    ...repository,
    pull_number: event.number,
  })
  if (pr.state !== "open") {
    return { ok: false, reason: `pull request is ${pr.state}` }
  }
  if (pr.base.ref !== BASE_BRANCH) {
    return { ok: false, reason: `pull request now targets ${pr.base.ref}` }
  }
  if (pr.head.sha !== event.head.sha) {
    return {
      ok: false,
      reason: `head moved from ${event.head.sha} to ${pr.head.sha}; the run for the new commit deploys it`,
    }
  }
  if (mode === "fork") {
    const { data } = await github.rest.actions.getReviewsForRun({
      ...repository,
      run_id: runId,
    })
    const approval = approvalOf(data)
    if (approval !== "approved") {
      return {
        ok: false,
        reason: `run has ${approval === "missing" ? "no" : "a rejected"} approval for environment "${APPROVAL_ENVIRONMENT}"`,
      }
    }
    return { ok: true, reason: `approved ${pr.head.sha}` }
  }
  // `trusted` skipped the approval, so trust must still hold for this rerun.
  const live = await authorize({ github, repository, pr })
  if (live.mode !== "trusted") {
    return {
      ok: false,
      reason: `no longer trusted (${live.reason}); re-run all jobs to request approval`,
    }
  }
  return { ok: true, reason: live.reason }
}

const repositoryOf = (context) => ({
  owner: context.repo.owner,
  repo: context.repo.repo,
})

/** `actions/github-script` entry point for the `authorize` job. */
export const runAuthorize = async ({ github, context, core }) => {
  const pr = context.payload.pull_request
  const decision = await authorize({
    github,
    repository: repositoryOf(context),
    pr,
  })
  core.setOutput("mode", decision.mode)
  core.setOutput("stage", previewStage(pr.number))
  const line = `Preview for #${pr.number} at \`${pr.head.sha}\`: **${decision.mode}**, ${decision.reason}.`
  if (decision.mode === "skip") {
    core.warning(line)
  } else {
    core.info(line)
  }
  await core.summary.addRaw(line, true).write()
  return decision
}

/** `actions/github-script` entry point for the deploy job's pre-check. */
export const runVerify = async ({ github, context, core, mode }) => {
  const event = context.payload.pull_request
  const result = await verify({
    github,
    repository: repositoryOf(context),
    event,
    mode,
    runId: context.runId,
  })
  const line = `Deploy #${event.number} at \`${event.head.sha}\` (${mode}): ${result.ok ? "verified" : "refused"}, ${result.reason}.`
  await core.summary.addRaw(line, true).write()
  if (!result.ok) {
    core.setFailed(line)
    return result
  }
  core.info(line)
  core.setOutput("verified", "true")
  return result
}
