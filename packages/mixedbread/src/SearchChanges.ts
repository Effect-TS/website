import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"

const DIRECTORIES_OF_INTEREST = [
  "apps/web/src/content/docs/",
  "apps/web/src/content/blog/",
  "apps/web/src/features/api-reference/",
  "packages/domain/",
  "packages/api-reference/",
  "packages/mixedbread/",
  "packages/alchemy-mixedbread/",
] as const

const FILES_OF_INTEREST = new Set([
  ".github/workflows/preview.yml",
  "alchemy.run.ts",
  "apps/web/package.json",
  "apps/web/src/content.config.ts",
  "apps/web/src/features/search/domain.ts",
  "package.json",
  "pnpm-lock.yaml",
])

export const includes = (path: string): boolean =>
  FILES_OF_INTEREST.has(path) ||
  DIRECTORIES_OF_INTEREST.some((prefix) => path.startsWith(prefix))

export const any = (paths: Iterable<string>): boolean => {
  for (const path of paths) {
    if (includes(path)) return true
  }
  return false
}

export class SearchChangesError extends Schema.TaggedError<
  SearchChangesError,
  { readonly brand: unique symbol }
>()("SearchChangesError", { message: Schema.String }) {}

export interface BetweenOptions {
  /** Repository to diff; the current directory when omitted. */
  readonly cwd?: string | undefined
}

export class SearchChanges extends Context.Service<
  SearchChanges,
  {
    /**
     * Whether the commits on `head` since it forked from `base` change the
     * search index. Commits that landed on `base` afterwards do not count, so
     * a pull request that is behind its base is judged by its own changes.
     */
    readonly between: (
      base: string,
      head: string,
      options?: BetweenOptions,
    ) => Effect.Effect<boolean, SearchChangesError>
  }
>()("@website/mixedbread/SearchChanges", {
  make: Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const diff = (range: string, cwd: string | undefined) =>
      Effect.gen(function* () {
        const process = yield* spawner.spawn(
          ChildProcess.make({ cwd })`git diff --name-only ${range}`,
        )
        const [paths, stderr] = yield* Effect.all(
          [
            process.stdout.pipe(
              Stream.decodeText({ encoding: "utf8" }),
              Stream.splitLines,
              Stream.runCollect,
            ),
            process.stderr.pipe(
              Stream.decodeText({ encoding: "utf8" }),
              Stream.mkString,
            ),
          ],
          { concurrency: 2 },
        )
        const exitCode = yield* process.exitCode
        return { paths, stderr, exitCode }
      }).pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) =>
            new SearchChangesError({
              message: `git diff ${range} failed: ${cause.message}`,
            }),
        ),
      )

    const between = Effect.fn("SearchChanges.between")(function* (
      base: string,
      head: string,
      options?: BetweenOptions,
    ) {
      const range = `${base}...${head}`
      const { paths, stderr, exitCode } = yield* diff(range, options?.cwd)
      // An unknown revision prints nothing on stdout, which would otherwise
      // read as "no search changes" and silently skip the preview store.
      if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
        return yield* new SearchChangesError({
          message: `git diff ${range} exited with ${String(exitCode)}: ${stderr.trim()}`,
        })
      }
      return any(paths)
    })

    return { between }
  }),
}) {}

export const layer = Layer.effect(SearchChanges, SearchChanges.make)
