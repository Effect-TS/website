import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as PlatformError from "effect/PlatformError"
import * as Schema from "effect/Schema"
import * as Artifacts from "./Artifacts.ts"
import * as Digest from "./Digest.ts"

export class CompilationCache extends Context.Service<
  CompilationCache,
  {
    /**
     * Replays every link lookup, including unresolved references. Missing or
     * damaged records and changed links are misses. Filesystem failures propagate.
     * Copies verified hits from a previous build into the output store.
     */
    readonly lookup: (
      key: string,
      resolve: Resolve,
      previous?: Artifacts.ArtifactStore["Service"],
    ) => Effect.Effect<Option.Option<StoredModule>, PlatformError.PlatformError>

    /** Stores the document before its lookup record and repairs corrupt objects. */
    readonly save: (
      key: string,
      content: string,
      lookups: ReadonlyArray<Lookup>,
    ) => Effect.Effect<
      StoredModule,
      PlatformError.PlatformError | Schema.SchemaError
    >
  }
>()("@website/api-reference/CompilationCache") {}

export interface StoredModule {
  readonly digest: Digest.ModuleDigest
  readonly written: number
}

const Target = Schema.Union([
  Schema.String,
  Schema.Struct({
    packageName: Schema.String,
    packagePath: Schema.String,
    qualifiedName: Schema.String,
  }),
])
export type Target = typeof Target.Type
export type Resolve = (target: Target) => string | undefined
const Lookup = Schema.Struct({
  target: Target,
  href: Schema.NullOr(Schema.String),
})

export type Lookup = typeof Lookup.Type

const checksum = (
  key: string,
  hash: Digest.ModuleDigest,
  lookups: ReadonlyArray<Lookup>,
) => Digest.digest(JSON.stringify([key, hash, lookups]))

const make = Effect.gen(function* () {
  const store = yield* Artifacts.ArtifactStore
  const recordJson = Schema.fromJsonString(
    Schema.Struct({
      digest: Digest.ModuleDigest,
      lookups: Schema.Array(Lookup),
      checksum: Digest.Digest,
    }),
  )
  const decodeRecord = Schema.decodeOption(recordJson)
  const encodeRecord = Schema.encodeEffect(recordJson)

  const lookup = Effect.fnUntraced(function* (
    key: string,
    resolve: Resolve,
    previous: Artifacts.ArtifactStore["Service"] = store,
  ) {
    const content = yield* previous.read(key)
    if (Option.isNone(content)) {
      return Option.none<StoredModule>()
    }
    const record = decodeRecord(content.value)
    if (Option.isNone(record)) {
      return Option.none<StoredModule>()
    }
    const { digest, lookups, checksum: expected } = record.value
    if (expected !== checksum(key, digest, lookups)) {
      return Option.none<StoredModule>()
    }
    for (const { target, href } of lookups) {
      if ((resolve(target) ?? null) !== href) {
        return Option.none<StoredModule>()
      }
    }
    const object = Artifacts.objectKey(digest)
    const document = yield* previous.read(object)
    if (Option.isNone(document) || Digest.digest(document.value) !== digest) {
      return Option.none<StoredModule>()
    }
    if (previous === store) {
      return Option.some({ digest, written: 0 })
    }
    yield* store.write(object, document.value)
    yield* store.write(key, content.value)
    return Option.some({ digest, written: Buffer.byteLength(document.value) })
  })

  const save = Effect.fnUntraced(function* (
    key: string,
    content: string,
    lookups: ReadonlyArray<Lookup>,
  ) {
    const digest = Digest.ModuleDigest.make(Digest.digest(content))
    const object = Artifacts.objectKey(digest)
    const existing = yield* store.read(object)
    const fresh = Option.isNone(existing) || existing.value !== content
    if (fresh) {
      yield* store.write(object, content)
    }
    const record = yield* encodeRecord({
      digest,
      lookups,
      checksum: checksum(key, digest, lookups),
    })
    yield* store.write(key, record)
    return { digest, written: fresh ? Buffer.byteLength(content) : 0 }
  })

  return CompilationCache.of({ lookup, save })
})

export const layer = Layer.effect(CompilationCache, make)
