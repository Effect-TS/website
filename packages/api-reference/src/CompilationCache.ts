import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Artifacts from "./Artifacts.ts"
import * as Digest from "./Digest.ts"

import * as SourceDigest from "./SourceDigest.ts"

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

export const make = Effect.gen(function* () {
  const store = yield* Artifacts.ArtifactStore
  const compilerId = yield* SourceDigest.compiler
  const keyFor = (id: string, fingerprint: string) =>
    "inputs/" + Digest.digest(JSON.stringify([compilerId, id, fingerprint]))
  const recordJson = Schema.fromJsonString(
    Schema.Struct({
      digest: Digest.ModuleDigest,
      lookups: Schema.Array(Lookup),
      checksum: Digest.Digest,
    }),
  )
  const decodeRecord = Schema.decodeOption(recordJson)
  const encodeRecord = Schema.encodeEffect(recordJson)

  /** Replay links and promote verified hits. Corruption is a miss, filesystem errors propagate. */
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

  /** Repair damaged objects and commit the lookup record last. */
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

  return { keyFor, lookup, save } as const
})
