// Run with: node --test ".github/scripts/*.test.mjs"
//
// node:test runs registered suites and tests itself, so `void` marks the
// promises describe and test return as intentionally unawaited.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import {
  JANITOR_USER_ID,
  approvalOf,
  authorize,
  previewStage,
  runAuthorize,
  runVerify,
  verify,
} from "./preview-authorization.mjs"

const repository = { owner: "Effect-TS", repo: "website" }

const pullRequest = (overrides = {}) => ({
  number: 42,
  state: "open",
  user: { id: 1, login: "sebastian" },
  base: { ref: "main", sha: "base" },
  head: { sha: "abc123", repo: { full_name: "Effect-TS/website" } },
  ...overrides,
})

const fork = (overrides = {}) =>
  pullRequest({
    user: { id: 2, login: "mike" },
    head: { sha: "abc123", repo: { full_name: "mike/website" } },
    ...overrides,
  })

const httpError = (status) =>
  Object.assign(new Error(`HTTP ${status}`), { status })

const protectedEnvironment = {
  protection_rules: [
    {
      type: "required_reviewers",
      reviewers: [{ type: "User", reviewer: { login: "tim" } }],
    },
  ],
}

/** Fake Octokit: each option is the response, an Error to throw, or a function of params. */
const fakeGitHub = ({
  permissions = {},
  environment = protectedEnvironment,
  live = pullRequest(),
  reviews = [],
} = {}) => {
  const calls = []
  const respond = (name, value, params) => {
    calls.push({ name, params })
    const result = typeof value === "function" ? value(params) : value
    if (result instanceof Error) {
      return Promise.reject(result)
    }
    return Promise.resolve({ data: result })
  }
  return {
    calls,
    rest: {
      repos: {
        getCollaboratorPermissionLevel: (params) =>
          respond(
            "getCollaboratorPermissionLevel",
            params.username in permissions
              ? { permission: permissions[params.username] }
              : httpError(404),
            params,
          ),
        getEnvironment: (params) =>
          respond("getEnvironment", environment ?? httpError(404), params),
      },
      pulls: { get: (params) => respond("pulls.get", live, params) },
      actions: {
        getReviewsForRun: (params) =>
          respond("getReviewsForRun", reviews, params),
      },
    },
  }
}

const approved = (environment = "fork") => ({
  state: "approved",
  environments: [{ name: environment }],
})

void describe("authorize", () => {
  void test("trusts same-repository authors with write access", async () => {
    for (const permission of ["write", "maintain", "admin"]) {
      const github = fakeGitHub({ permissions: { sebastian: permission } })
      const decision = await authorize({
        github,
        repository,
        pr: pullRequest(),
      })
      assert.equal(decision.mode, "trusted", permission)
      assert.ok(!github.calls.some((call) => call.name === "getEnvironment"))
    }
  })

  void test("trusts the Janitor app by immutable ID without a permission lookup", async () => {
    const github = fakeGitHub()
    const pr = pullRequest({
      user: { id: JANITOR_USER_ID, login: "renamed-bot" },
    })
    const decision = await authorize({ github, repository, pr })
    assert.equal(decision.mode, "trusted")
    assert.deepEqual(github.calls, [])
  })

  void test("does not trust a Janitor login with a different ID", async () => {
    const github = fakeGitHub()
    const pr = pullRequest({ user: { id: 7, login: "janitor" } })
    assert.equal((await authorize({ github, repository, pr })).mode, "fork")
  })

  void test("sends same-repository authors without write access to approval", async () => {
    for (const permissions of [
      { sebastian: "read" },
      { sebastian: "triage" },
      {},
    ]) {
      const github = fakeGitHub({ permissions })
      const decision = await authorize({
        github,
        repository,
        pr: pullRequest(),
      })
      assert.equal(decision.mode, "fork", JSON.stringify(permissions))
    }
  })

  void test("sends forks to approval without trusting their authors", async () => {
    const github = fakeGitHub({ permissions: { mike: "admin" } })
    const decision = await authorize({ github, repository, pr: fork() })
    assert.equal(decision.mode, "fork")
    assert.match(decision.reason, /abc123/)
    assert.ok(
      !github.calls.some(
        (call) => call.name === "getCollaboratorPermissionLevel",
      ),
    )
  })

  void test("does not trust the Janitor ID on a fork", async () => {
    const pr = fork({ user: { id: JANITOR_USER_ID, login: "janitor" } })
    assert.equal(
      (await authorize({ github: fakeGitHub(), repository, pr })).mode,
      "fork",
    )
  })

  void test("treats a deleted head repository as a fork", async () => {
    const pr = pullRequest({ head: { sha: "abc123", repo: null } })
    const github = fakeGitHub({ permissions: { sebastian: "admin" } })
    assert.equal((await authorize({ github, repository, pr })).mode, "fork")
  })

  void test("skips when the fork environment is missing or has no reviewers", async () => {
    const environments = [
      null,
      {},
      { protection_rules: [] },
      { protection_rules: [{ type: "wait_timer", wait_timer: 5 }] },
      { protection_rules: [{ type: "required_reviewers", reviewers: [] }] },
    ]
    for (const environment of environments) {
      const github = fakeGitHub({ environment })
      const decision = await authorize({ github, repository, pr: fork() })
      assert.equal(decision.mode, "skip", JSON.stringify(environment))
      assert.match(decision.reason, /required reviewers/)
    }
  })

  void test("skips pull requests that do not target main", async () => {
    const github = fakeGitHub({ permissions: { sebastian: "admin" } })
    const pr = pullRequest({ base: { ref: "next" } })
    assert.equal((await authorize({ github, repository, pr })).mode, "skip")
    assert.deepEqual(github.calls, [])
  })

  void test("propagates API errors other than not found", async () => {
    const github = fakeGitHub()
    github.rest.repos.getCollaboratorPermissionLevel = () =>
      Promise.reject(httpError(500))
    await assert.rejects(authorize({ github, repository, pr: pullRequest() }), {
      status: 500,
    })

    const environmentFails = fakeGitHub({ environment: () => httpError(403) })
    await assert.rejects(
      authorize({ github: environmentFails, repository, pr: fork() }),
      {
        status: 403,
      },
    )
  })
})

void describe("approvalOf", () => {
  void test("requires an approval for the fork environment", () => {
    assert.equal(approvalOf([]), "missing")
    assert.equal(approvalOf([approved("production")]), "missing")
    assert.equal(approvalOf([approved()]), "approved")
    assert.equal(approvalOf([approved(), approved()]), "approved")
  })

  void test("refuses any rejection for the fork environment", () => {
    const rejected = { state: "rejected", environments: [{ name: "fork" }] }
    assert.equal(approvalOf([rejected]), "rejected")
    assert.equal(approvalOf([approved(), rejected]), "rejected")
  })
})

void describe("verify", () => {
  const run = (mode, options = {}, event = pullRequest()) => {
    const github = fakeGitHub(options)
    return verify({ github, repository, event, mode, runId: 9 }).then(
      (result) => ({
        result,
        github,
      }),
    )
  }

  void test("accepts a trusted run whose pull request is unchanged", async () => {
    const { result } = await run("trusted", {
      permissions: { sebastian: "write" },
    })
    assert.equal(result.ok, true)
  })

  void test("accepts an approved fork run at the approved commit", async () => {
    const { result, github } = await run(
      "fork",
      { live: fork(), reviews: [approved()] },
      fork(),
    )
    assert.equal(result.ok, true)
    const reviews = github.calls.find(
      (call) => call.name === "getReviewsForRun",
    )
    assert.equal(reviews.params.run_id, 9)
  })

  void test("refuses a fork run without an approval", async () => {
    const { result } = await run("fork", { live: fork(), reviews: [] }, fork())
    assert.equal(result.ok, false)
    assert.match(result.reason, /no approval/)
  })

  void test("refuses a fork run with a rejection", async () => {
    const reviews = [
      approved(),
      { state: "rejected", environments: [{ name: "fork" }] },
    ]
    const { result } = await run("fork", { live: fork(), reviews }, fork())
    assert.equal(result.ok, false)
    assert.match(result.reason, /rejected/)
  })

  void test("refuses a stale commit after a push or rebase", async () => {
    const live = fork({
      head: { sha: "def456", repo: { full_name: "mike/website" } },
    })
    const { result, github } = await run(
      "fork",
      { live, reviews: [approved()] },
      fork(),
    )
    assert.equal(result.ok, false)
    assert.match(result.reason, /abc123 to def456/)
    assert.ok(!github.calls.some((call) => call.name === "getReviewsForRun"))
  })

  void test("refuses a closed or merged pull request", async () => {
    const { result } = await run("trusted", {
      live: pullRequest({ state: "closed" }),
      permissions: { sebastian: "admin" },
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /closed/)
  })

  void test("refuses a pull request retargeted away from main", async () => {
    const { result } = await run("trusted", {
      live: pullRequest({ base: { ref: "release" } }),
      permissions: { sebastian: "admin" },
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /targets release/)
  })

  void test("refuses a trusted rerun after the author lost write access", async () => {
    const { result } = await run("trusted", {
      permissions: { sebastian: "read" },
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /no longer trusted/)
  })

  void test("refuses unknown modes without calling GitHub", async () => {
    for (const mode of ["", "skip", "admin"]) {
      const { result, github } = await run(mode)
      assert.equal(result.ok, false, mode)
      assert.deepEqual(github.calls, [])
    }
  })
})

void describe("previewStage", () => {
  void test("names stages after positive pull request numbers", () => {
    assert.equal(previewStage(42), "pr-42")
    for (const invalid of [0, -1, 1.5, Number.NaN, "42", undefined]) {
      assert.throws(() => previewStage(invalid), /Invalid pull request number/)
    }
  })
})

const fakeCore = () => {
  const core = {
    outputs: {},
    failed: undefined,
    summaries: [],
    logs: [],
    setOutput: (name, value) => {
      core.outputs[name] = value
    },
    setFailed: (message) => {
      core.failed = message
    },
    info: (message) => core.logs.push(["info", message]),
    warning: (message) => core.logs.push(["warning", message]),
    summary: {
      addRaw: (text) => {
        core.summaries.push(text)
        return core.summary
      },
      write: async () => core.summary,
    },
  }
  return core
}

void describe("github-script entry points", () => {
  const context = (pr) => ({
    repo: repository,
    payload: { pull_request: pr },
    runId: 9,
  })

  void test("runAuthorize sets the mode and stage and reports the decision", async () => {
    const core = fakeCore()
    await runAuthorize({ github: fakeGitHub(), context: context(fork()), core })
    assert.deepEqual(core.outputs, { mode: "fork", stage: "pr-42" })
    assert.match(core.summaries[0], /\*\*fork\*\*/)
  })

  void test("runAuthorize warns when it skips", async () => {
    const core = fakeCore()
    await runAuthorize({
      github: fakeGitHub({ environment: null }),
      context: context(fork()),
      core,
    })
    assert.equal(core.outputs.mode, "skip")
    assert.equal(core.logs[0][0], "warning")
  })

  void test("runVerify marks the step verified only on success", async () => {
    const passing = fakeCore()
    await runVerify({
      github: fakeGitHub({ live: fork(), reviews: [approved()] }),
      context: context(fork()),
      core: passing,
      mode: "fork",
    })
    assert.equal(passing.outputs.verified, "true")
    assert.equal(passing.failed, undefined)

    const failing = fakeCore()
    await runVerify({
      github: fakeGitHub({ live: fork({ state: "closed" }) }),
      context: context(fork()),
      core: failing,
      mode: "fork",
    })
    assert.equal(failing.outputs.verified, undefined)
    assert.match(failing.failed, /refused, pull request is closed/)
  })
})
