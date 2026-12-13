import * as ApiReference from "@website/domain/ApiReference"
import * as ApiReferenceSnapshot from "@website/domain/ApiReferenceSnapshot"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Artifacts from "./Artifacts.ts"
import type * as Dataset from "./Dataset.ts"
import * as Process from "./Process.ts"
import * as R2 from "./R2.ts"
import * as Release from "./Release.ts"
import * as ReleaseTag from "./ReleaseTag.ts"

export class PublicationStore extends Context.Service<
  PublicationStore,
  {
    readonly catalog: (
      key: string,
    ) => Effect.Effect<CatalogResult, R2.StorageError | Schema.SchemaError>

    readonly stage: (
      key: string,
      bytes: Uint8Array,
      hash: string,
    ) => Effect.Effect<void, R2.StorageError | Artifacts.IntegrityError>

    readonly commit: (
      key: string,
      value: Release.Catalog,
      etag?: string,
    ) => Effect.Effect<
      void,
      R2.StorageError | CatalogConflict | Schema.SchemaError
    >
  }
>()("@website/api-reference/PublicationStore") {}

export interface CatalogResult {
  readonly value: Release.Catalog
  readonly etag?: string
}

const catalogJson = Schema.fromJsonString(Release.Catalog)
const decodeCatalog = Schema.decodeEffect(catalogJson)
const encodeCatalog = Schema.encodeEffect(catalogJson)

const makeR2 = Effect.gen(function* () {
  const r2 = yield* R2.R2

  const catalog = Effect.fn("PublicationStore.catalog")(function* (
    key: string,
  ) {
    const object = yield* r2.getObject(key)
    if (Option.isNone(object)) return { value: { releases: {} } }
    const { bytes, etag } = object.value
    if (!etag)
      return yield* new R2.StorageError({ key, operation: "read catalog etag" })
    const value = yield* decodeCatalog(new TextDecoder().decode(bytes))
    return { value, etag }
  })

  const stage = Effect.fn("PublicationStore.stage")(function* (
    key: string,
    bytes: Uint8Array,
    hash: string,
  ) {
    // A pre-existing object must pass the same read-back check as a new upload.
    yield* r2.putObjectIfAbsent(key, bytes)
    const object = yield* r2.getObject(key)
    if (Option.isNone(object))
      return yield* new R2.StorageError({
        key,
        operation: "verify",
        status: 404,
      })
    yield* Artifacts.verify(key, object.value.bytes, hash)
  })

  const commit = Effect.fn("PublicationStore.commit")(function* (
    key: string,
    value: Release.Catalog,
    etag?: string,
  ) {
    const bytes = new TextEncoder().encode(yield* encodeCatalog(value))
    const committed = yield* etag === undefined
      ? r2.putObjectIfAbsent(key, bytes)
      : r2.putObjectIfMatch(key, bytes, etag)
    if (!committed) return yield* new CatalogConflict({ key })
  })

  return PublicationStore.of({ catalog, stage, commit })
})

export const layerR2 = Layer.effect(PublicationStore, makeR2)

const renderJson = Schema.fromJsonString(
  Schema.Struct({
    channel: ApiReference.Version,
    revision: ApiReferenceSnapshot.GitRevision,
    coreVersion: ApiReference.Release,
    release: Schema.optional(ApiReference.Release),
    files: Schema.Array(
      Schema.Struct({ path: Schema.NonEmptyString, hash: Artifacts.Digest }),
    ),
  }),
)
const encodeRender = Schema.encodeEffect(renderJson)
const decodeRender = Schema.decodeEffect(renderJson)

export class InvalidRender extends Schema.TaggedError<InvalidRender>()(
  "InvalidRender",
  {
    path: Schema.String,
    message: Schema.String,
  },
) {}
export class ImmutableRelease extends Schema.TaggedError<ImmutableRelease>()(
  "ImmutableRelease",
  {
    release: ApiReference.Release,
  },
) {}

export const prepareRender = Effect.fn("Publisher.prepareRender")(function* (
  dir: string,
  channels: Dataset.Manifest["channels"],
  release?: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (!Object.keys(channels).length)
    return yield* new InvalidRender({ path: dir, message: "No API modules" })
  const assetsDir = path.join(dir, "api-assets")
  const assets = yield* Effect.filter(
    yield* fs.readDirectory(assetsDir, { recursive: true }),
    Effect.fnUntraced(function* (name) {
      return (yield* fs.stat(path.join(assetsDir, name))).type === "File"
    }),
    { concurrency: 4 },
  )
  for (const [channel, group] of Object.entries(channels)) {
    const coreVersion = group.release
    if (
      !coreVersion ||
      ApiReference.channelOf(coreVersion) !== channel ||
      (release !== undefined && release !== coreVersion)
    )
      return yield* new InvalidRender({
        path: dir,
        message: "Missing or mismatched Effect release",
      })
    const base = Release.apiRoot(channel, release).slice(1)
    const paths = new Set(
      assets.map((name) => "api-assets/" + name.split(path.sep).join("/")),
    )
    paths.add(base + "/index.html")
    for (const { slug, modules } of group.packages) {
      const pkg = base + "/" + slug
      paths.add(pkg + "/index.html")
      for (const module of modules)
        paths.add(pkg + "/" + module.path + "/index.html")
    }
    const files = yield* Effect.forEach(
      [...paths].sort(),
      Effect.fnUntraced(function* (name) {
        const bytes = yield* fs.readFile(path.join(dir, name))
        if (!bytes.length)
          return yield* new InvalidRender({
            path: name,
            message: "Empty render output",
          })
        return { path: name, hash: Artifacts.digest(bytes) }
      }),
      { concurrency: 4 },
    )
    const json = yield* encodeRender({
      channel,
      revision: group.revision,
      coreVersion,
      release,
      files,
    })
    yield* fs.writeFileString(path.join(dir, channel + ".json"), json)
  }
})

export class CatalogConflict extends Schema.TaggedError<CatalogConflict>()(
  "CatalogConflict",
  { key: Schema.String },
) {}

export const publishRender = Effect.fn("Publisher.publishRender")(function* (
  dir: string,
  channel: string,
) {
  const store = yield* PublicationStore
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filename =
    (yield* Schema.decodeEffect(ApiReference.Version)(channel)) + ".json"
  const render = yield* decodeRender(
    yield* fs.readFileString(path.join(dir, filename)),
  )
  const base = Release.apiRoot(channel, render.release).slice(1) + "/"
  if (
    render.channel !== channel ||
    ApiReference.channelOf(render.coreVersion) !== channel ||
    (render.release && render.release !== render.coreVersion) ||
    !render.files.some((f) => f.path === base + "index.html")
  ) {
    return yield* new InvalidRender({
      path: dir,
      message: "Incomplete or mismatched render",
    })
  }
  for (const file of render.files) {
    const name = file.path
    if (
      (!name.startsWith(base) && !name.startsWith("api-assets/")) ||
      name.includes("\\") ||
      name.split("/").some((part) => !part || part === ".." || part === ".")
    ) {
      return yield* new InvalidRender({
        path: name,
        message: "Invalid render path",
      })
    }
  }
  const runner = yield* Process.CommandRunner
  yield* ReleaseTag.verifyReleaseTag(
    runner.run,
    channel,
    render.coreVersion,
    render.revision,
  )
  const id = Release.RenderId.make(
    Artifacts.digest(yield* encodeRender(render)),
  )
  const key = "catalog/" + channel + ".json"
  const { value, etag } = yield* store.catalog(key)
  const old = render.release ? value.releases[render.release] : value.current
  if (old === id) return id
  if (old && render.release)
    return yield* new ImmutableRelease({ release: render.release })
  yield* Effect.forEach(
    render.files,
    Effect.fnUntraced(function* ({ path: name, hash }) {
      const bytes = yield* fs.readFile(path.join(dir, name))
      yield* Artifacts.verify(name, bytes, hash)
      yield* store.stage(
        name.startsWith("api-assets/") ? name : "renders/" + id + "/" + name,
        bytes,
        hash,
      )
    }),
    { concurrency: 6, discard: true },
  )
  const updated = render.release
    ? { ...value, releases: { ...value.releases, [render.release]: id } }
    : { ...value, current: id }
  yield* store.commit(key, updated, etag)
  return id
})
