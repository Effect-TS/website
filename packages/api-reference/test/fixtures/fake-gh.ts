/**
 * A fake `gh` and `git` shared by the in-process Snapshot tests and the CLI
 * smoke tests. It is configured through GH_* variables: in-process tests pass
 * a plain object, while the CLI tests' `gh` executable passes its own
 * environment. Every `gh` call is appended to GH_LOG, and deployments live in
 * the GH_DEPLOYMENTS file, as GitHub would keep them.
 */
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs"

export type FakeEnvironment = Readonly<Record<string, string | undefined>>

export interface FakeResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

const ok = (stdout = ""): FakeResult => ({ stdout, stderr: "", exitCode: 0 })
const fail = (stderr: string): FakeResult => ({
  stdout: "",
  stderr: stderr + "\n",
  exitCode: 1,
})

/** Split items into pages, as gh --paginate --slurp prints them; an empty listing is still one page. */
const slurp = (items: ReadonlyArray<unknown>, size: number) => {
  const pages: Array<Array<unknown>> = []
  for (let index = 0; index === 0 || index < items.length; index += size) {
    pages.push(items.slice(index, index + size))
  }
  return JSON.stringify(pages)
}

export function fakeGh(
  arguments_: ReadonlyArray<string>,
  readInput: () => string,
  env: FakeEnvironment,
): FakeResult {
  appendFileSync(env.GH_LOG!, arguments_.join(" ") + "\n")
  const [command, subcommand] = arguments_
  if (command === "repo" && subcommand === "view") {
    return ok('{"nameWithOwner":"effect-ts/website"}')
  }
  if (
    command === "api" &&
    arguments_.some((argument) => argument.includes("/deployments"))
  ) {
    if (env.GH_DEPLOYMENTS_FAIL !== undefined) {
      return fail("HTTP 403: Resource not accessible by integration")
    }
    const file = env.GH_DEPLOYMENTS
    const stored =
      file !== undefined && existsSync(file) ? readFileSync(file, "utf8") : "[]"
    const statuses = arguments_.find((argument) =>
      argument.endsWith("/statuses"),
    )
    if (statuses !== undefined) {
      if (env.GH_STATUSES_FAIL !== undefined) {
        return fail("HTTP 502: Bad Gateway")
      }
      const body = JSON.parse(readInput())
      const id = Number(statuses.split("/").at(-2))
      appendFileSync(file + ".statuses", JSON.stringify({ id, ...body }) + "\n")
      return ok("{}")
    }
    if (subcommand === "--method") {
      const body = JSON.parse(readInput())
      const deployments = JSON.parse(stored)
      // Listed oldest first, so readers must not rely on GitHub's order.
      const created = { ...body, id: deployments.length + 100, sha: body.ref }
      deployments.push(created)
      writeFileSync(file!, JSON.stringify(deployments))
      return ok(env.GH_DEPLOYMENT_CREATED ?? JSON.stringify(created))
    }
    if (env.GH_DEPLOYMENT_PAGES !== undefined) {
      return ok(env.GH_DEPLOYMENT_PAGES)
    }
    if (arguments_.includes("--paginate") && arguments_.includes("--slurp")) {
      let deployments: Array<unknown>
      try {
        deployments = JSON.parse(stored)
      } catch {
        return ok(stored)
      }
      return ok(slurp(deployments, Number(env.GH_DEPLOYMENTS_PAGE_SIZE ?? 100)))
    }
    return ok(stored)
  }
  if (command === "api" && subcommand?.includes("/compare/")) {
    return ok(env.GH_COMPARISON ?? "ahead")
  }
  if (command === "api") {
    if (env.GH_RELEASES_FAIL !== undefined) {
      return fail("HTTP 500: Internal Server Error")
    }
    if (env.GH_RELEASE_PAGES !== undefined) {
      return ok(env.GH_RELEASE_PAGES)
    }
    if (arguments_.includes("--paginate") && arguments_.includes("--slurp")) {
      return ok(
        slurp(
          JSON.parse(env.GH_RELEASES ?? "[]"),
          Number(env.GH_RELEASES_PAGE_SIZE ?? 100),
        ),
      )
    }
    return ok(env.GH_RELEASES ?? "[]")
  }
  if (command === "release" && subcommand === "view") {
    const state =
      env.GH_RELEASE_STATES === undefined
        ? env.GH_RELEASE_STATE
        : JSON.parse(env.GH_RELEASE_STATES)[arguments_[2]]
    return state === undefined ? fail("release not found") : ok(state)
  }
  if (command === "release" && subcommand === "download") {
    const directory = arguments_[arguments_.indexOf("--dir") + 1]
    if (env.GH_MANIFESTS !== undefined) {
      writeFileSync(
        directory + "/manifest.json",
        JSON.parse(env.GH_MANIFESTS)[arguments_[2]] ?? "{}",
      )
    } else if (env.GH_ASSETS === undefined) {
      writeFileSync(directory + "/manifest.json", env.GH_MANIFEST ?? "")
    } else {
      arguments_.forEach((argument, index) => {
        if (arguments_[index - 1] === "--pattern") {
          copyFileSync(
            env.GH_ASSETS + "/" + argument,
            directory + "/" + argument,
          )
        }
      })
    }
  }
  return ok()
}

/** `git ls-remote` for the peeled release tags of the given revisions. */
export function fakeGit(
  arguments_: ReadonlyArray<string>,
  tags: Readonly<Record<string, string>>,
): FakeResult {
  const tag = arguments_[3]
  const revision = tag === undefined ? undefined : tags[tag]
  if (arguments_[0] !== "ls-remote" || revision === undefined) {
    return { stdout: "", stderr: "", exitCode: 1 }
  }
  return ok(`${revision}\t${tag}\n`)
}
