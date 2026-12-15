import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, test } from "vite-plus/test"
import * as SearchChanges from "../src/SearchChanges.ts"

test("detects search index source changes", () => {
  const paths = [
    "apps/web/src/content/docs/getting-started.mdx",
    "apps/web/src/content/blog/release.mdx",
    "apps/web/src/content.config.ts",
    "apps/web/src/features/api-reference/model.ts",
    "apps/web/src/features/search/domain.ts",
    "packages/domain/src/ApiReference.ts",
    "packages/api-reference/src/Generate.ts",
    "packages/mixedbread/src/Mixedbread.ts",
    "packages/alchemy-mixedbread/src/VectorStore.ts",
    "apps/web/package.json",
    "package.json",
    "pnpm-lock.yaml",
    "alchemy.run.ts",
    ".github/workflows/preview.yml",
  ]

  for (const path of paths) {
    assert.equal(SearchChanges.includes(path), true, path)
  }
})

test("ignores unrelated changes and similar prefixes", () => {
  const paths = [
    "README.md",
    "apps/web/src/pages/index.astro",
    "apps/web/src/content/docs-notes/example.mdx",
    "packages/domain-old/src/index.ts",
    ".github/workflows/check.yml",
  ]

  assert.equal(SearchChanges.any(paths), false)
})

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Mattia",
      GIT_AUTHOR_EMAIL: "mattia@example.com",
      GIT_COMMITTER_NAME: "Mattia",
      GIT_COMMITTER_EMAIL: "mattia@example.com",
    },
  }).trim()

const commit = (cwd: string, path: string, message: string) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true })
  writeFileSync(join(cwd, path), message)
  git(cwd, "add", path)
  git(cwd, "commit", "--quiet", "-m", message)
  return git(cwd, "rev-parse", "HEAD")
}

// main: root -> docs change; pr branches from root with an unrelated change.
const repository = () => {
  const cwd = mkdtempSync(join(tmpdir(), "search-changes-"))
  git(cwd, "init", "--quiet", "--initial-branch=main")
  const root = commit(cwd, "README.md", "root")
  git(cwd, "checkout", "--quiet", "-b", "pr")
  const unrelated = commit(cwd, "apps/web/src/pages/index.astro", "page")
  const docs = commit(cwd, "apps/web/src/content/docs/intro.mdx", "docs")
  git(cwd, "checkout", "--quiet", "main")
  const main = commit(cwd, "apps/web/src/content/blog/post.mdx", "blog")
  return { cwd, root, unrelated, docs, main }
}

const between = (base: string, head: string, cwd: string) =>
  SearchChanges.SearchChanges.use((service) =>
    service.between(base, head, { cwd }),
  ).pipe(
    Effect.provide(SearchChanges.layer.pipe(Layer.provide(NodeServices.layer))),
  )

describe("SearchChanges.between", () => {
  const repo = repository()
  afterAll(() => rmSync(repo.cwd, { recursive: true, force: true }))

  it.effect(
    "ignores search changes that landed on the base after the fork",
    () =>
      Effect.gen(function* () {
        assert.isFalse(yield* between(repo.main, repo.unrelated, repo.cwd))
      }),
  )

  it.effect("detects search changes on the pull request", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* between(repo.main, repo.docs, repo.cwd))
    }),
  )

  it.effect(
    "fails instead of reporting no changes for an unknown revision",
    () =>
      Effect.gen(function* () {
        const error = yield* between(
          repo.main,
          "0000000000000000000000000000000000000000",
          repo.cwd,
        ).pipe(Effect.flip)
        assert.strictEqual(error._tag, "SearchChangesError")
        assert.include(error.message, "exited with")
      }),
  )
})
