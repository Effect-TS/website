import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import type * as PlatformError from "effect/PlatformError"
import * as Digest from "./Digest.ts"

export class ArtifactStore extends Context.Service<
  ArtifactStore,
  {
    /** Returns None only when the key is absent. Other filesystem failures propagate. */
    readonly read: (
      key: string,
    ) => Effect.Effect<Option.Option<string>, PlatformError.PlatformError>

    /** Requires a stored artifact whose SHA-256 matches the supplied digest. */
    readonly readVerified: (
      key: string,
      expected: Digest.Digest,
    ) => Effect.Effect<string, ReadError>

    /** Atomically replaces an artifact after its complete contents have been written. */
    readonly write: (
      key: string,
      content: string,
    ) => Effect.Effect<void, PlatformError.PlatformError>
  }
>()("@website/api-reference/ArtifactStore") {}

export type ReadError =
  | MissingArtifact
  | Digest.IntegrityError
  | PlatformError.PlatformError

export class MissingArtifact extends Schema.TaggedError<
  MissingArtifact,
  { readonly brand: unique symbol }
>()("MissingArtifact", { key: Schema.String }) {}
export const makeLocal = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const read = Effect.fnUntraced(function* (key: string) {
    return yield* fs.readFileString(path.join(root, key)).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(Option.none<string>()),
      ),
    )
  })

  const readVerified = Effect.fnUntraced(function* (
    key: string,
    expected: Digest.Digest,
  ) {
    const content = yield* read(key)
    if (Option.isNone(content)) {
      return yield* new MissingArtifact({ key })
    }
    yield* Digest.verify(key, content.value, expected)
    return content.value
  })

  const write = Effect.fnUntraced(function* (key: string, content: string) {
    const target = path.join(root, key)
    const directory = path.dirname(target)
    yield* fs.makeDirectory(directory, { recursive: true })
    const temp = yield* fs.makeTempFileScoped({ directory })
    yield* fs.writeFileString(temp, content)
    yield* fs.rename(temp, target)
  }, Effect.scoped)

  return ArtifactStore.of({ read, readVerified, write })
})

/** Top-level entries of a local store, so a stale store may be replaced but an unrelated directory may not. */
export const storeEntries: ReadonlyArray<string> = [
  "datasets",
  "inputs",
  "objects",
]

export class ReplaceError extends Schema.TaggedError<
  ReplaceError,
  { readonly brand: unique symbol }
>()("ReplaceError", {
  destination: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Refuse the working directory, its ancestors, non-directories and directories
 * holding entries outside `accepts`. Returns the resolved path and whether it exists.
 */
const inspectDestination = Effect.fnUntraced(function* (
  destination: string,
  accepts: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolved = path.resolve(destination)
  const fail = (message: string) =>
    Effect.fail(new ReplaceError({ destination: resolved, message }))
  const toCwd = path.relative(resolved, path.resolve("."))
  const outside =
    toCwd === ".." ||
    toCwd.startsWith(`..${path.sep}`) ||
    path.isAbsolute(toCwd)
  if (destination.length === 0 || !outside) {
    return yield* fail(
      `Refusing to replace ${resolved}: it contains the working directory`,
    )
  }
  const stat = yield* fs.lstat(resolved).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed(Option.none<FileSystem.File.Info>()),
    ),
  )
  if (Option.isNone(stat)) {
    return { resolved, exists: false }
  }
  if (stat.value.type !== "Directory") {
    return yield* fail(
      `Refusing to replace ${resolved}: expected a directory, found ${stat.value.type}`,
    )
  }
  const unrelated = (yield* fs.readDirectory(resolved)).filter(
    (entry) => !accepts.includes(entry),
  )
  if (unrelated.length > 0) {
    return yield* fail(
      `Refusing to replace ${resolved}: unexpected entries ${unrelated.sort().join(", ")}`,
    )
  }
  return { resolved, exists: true }
})

/**
 * Check that `destination` may be replaced, then create a scoped staging
 * directory beside it, so a finished tree can move in with a rename.
 */
export const stageBeside = Effect.fnUntraced(function* (
  destination: string,
  accepts: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { resolved } = yield* inspectDestination(destination, accepts)
  yield* fs.makeDirectory(path.dirname(resolved), { recursive: true })
  return yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(resolved),
    prefix: `.${path.basename(resolved)}-staging-`,
  })
})

/**
 * Replace `destination` with the finished `tree`. The previous directory is
 * moved aside, restored if the promotion fails, and removed only after it
 * succeeds. If the rollback itself fails, the previous directory is kept and
 * its location reported.
 */
export const swapDirectory = Effect.fnUntraced(function* (
  tree: string,
  destination: string,
  accepts: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { resolved, exists } = yield* inspectDestination(destination, accepts)
  const promote = fs.rename(tree, resolved).pipe(
    Effect.mapError(
      (cause) =>
        new ReplaceError({
          destination: resolved,
          message: `Unable to move the new directory into ${resolved}`,
          cause,
        }),
    ),
  )
  if (!exists) {
    return yield* promote
  }
  // Once the previous tree moves aside, an interruption must not strand it:
  // the swap, or its rollback, completes before the fiber stops.
  const { discardBackup } = yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const backup = yield* fs.makeTempDirectory({
        directory: path.dirname(resolved),
        prefix: `.${path.basename(resolved)}-previous-`,
      })
      const discardBackup = fs
        .remove(backup, { recursive: true })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning(`Unable to remove ${backup}`, cause),
          ),
        )
      const previous = path.join(backup, "previous")
      yield* fs
        .rename(resolved, previous)
        .pipe(Effect.tapError(() => discardBackup))
      yield* promote.pipe(
        Effect.tapError(() =>
          fs.rename(previous, resolved).pipe(
            Effect.andThen(discardBackup),
            Effect.mapError(
              (cause) =>
                new ReplaceError({
                  destination: resolved,
                  message: `Unable to move the previous directory back into ${resolved}; it remains at ${previous}`,
                  cause,
                }),
            ),
          ),
        ),
      )
      return { discardBackup }
    }),
  )
  yield* discardBackup
})

export const layerLocal = (root: string) =>
  Layer.effect(ArtifactStore, makeLocal(root))

export const objectKey = (hash: Digest.ModuleDigest) => `objects/${hash}.json`
