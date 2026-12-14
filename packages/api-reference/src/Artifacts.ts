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

export const layerLocal = (root: string) =>
  Layer.effect(ArtifactStore, makeLocal(root))

export const objectKey = (hash: Digest.ModuleDigest) => `objects/${hash}.json`
