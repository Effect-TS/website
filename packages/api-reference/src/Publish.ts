import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as ApiReference from "@website/domain/ApiReference"
import * as ApiReferenceSnapshot from "@website/domain/ApiReferenceSnapshot"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"
import * as Schema from "effect/Schema"
import * as Digest from "./Digest.ts"
import type * as Dataset from "./Dataset.ts"
import * as GitHub from "./GitHub.ts"
import * as ObjectStore from "./ObjectStore.ts"

export class Publisher extends Context.Service<
  Publisher,
  {
    /**
     * Writes a local `<channel>.json` manifest in `dir` for each rendered channel.
     * Checks that expected pages and discovered assets are nonempty and records
     * their SHA-256 hashes. Pass the exact Effect release to prepare an archive,
     * or omit it to prepare the current pages. No files are uploaded.
     */
    readonly prepareRender: (
      dir: string,
      channels: Dataset.Manifest["channels"],
      release?: string,
    ) => Effect.Effect<void, RenderError>

    /**
     * Validates the prepared manifest and checks that the Effect release tag
     * points to its recorded Git revision. Verifies and stages each file before
     * updating the channel catalog, then returns the render ID.
     *
     * Publishing the same render again returns its ID without uploading files.
     * A new render can replace the current pages, but replacing an archived
     * release requires its exact previous render ID as a repair precondition.
     */
    readonly publishRender: (
      dir: string,
      channel: string,
      replaceRender: string | undefined,
    ) => Effect.Effect<
      typeof ApiReference.RenderId.Type,
      PublishError,
      PublicationStore | GitHub.GitHub
    >
  }
>()("@website/api-reference/Publisher") {}

export class PublicationStore extends Context.Service<
  PublicationStore,
  {
    /**
     * Reads the channel's current and archived render IDs and the ETag to pass
     * to `commit`. A missing catalog returns an empty catalog without an ETag.
     * An existing catalog must have a valid schema and an ETag.
     */
    readonly catalog: (
      key: string,
    ) => Effect.Effect<
      CatalogResult,
      ObjectStore.StorageError | Schema.SchemaError
    >

    /**
     * Uploads a page or asset only if its key is unused, leaving the catalog
     * unchanged. Reads back even pre-existing objects and fails with
     * `IntegrityError` if the stored bytes do not match the expected SHA-256 hash.
     */
    readonly stage: (
      key: string,
      bytes: Uint8Array,
      hash: string,
    ) => Effect.Effect<void, ObjectStore.StorageError | Digest.IntegrityError>

    /**
     * Publishes the updated catalog after all referenced files have been staged.
     * With an ETag, replaces the catalog only if it still matches the version
     * read by `catalog`. Without one, creates the catalog only if it is absent.
     * A failed condition yields `CatalogConflict` to prevent lost updates.
     */
    readonly commit: (
      key: string,
      value: ApiReference.Catalog,
      etag?: CatalogResult["etag"],
    ) => Effect.Effect<
      void,
      ObjectStore.StorageError | CatalogConflict | Schema.SchemaError
    >
  }
>()("@website/api-reference/PublicationStore") {}

export interface CatalogResult {
  readonly value: ApiReference.Catalog
  readonly etag?: string | undefined
}

type RenderError =
  | InvalidRender
  | PlatformError.PlatformError
  | Schema.SchemaError
type PublishError =
  | RenderError
  | ImmutableRelease
  | CatalogConflict
  | Digest.IntegrityError
  | GitHub.GitHubError
  | GitHub.InvalidReleaseTag
  | ObjectStore.StorageError

export class InvalidRender extends Schema.TaggedError<
  InvalidRender,
  { readonly brand: unique symbol }
>()("InvalidRender", {
  path: Schema.String,
  message: Schema.String,
}) {}
export class ImmutableRelease extends Schema.TaggedError<
  ImmutableRelease,
  { readonly brand: unique symbol }
>()("ImmutableRelease", {
  release: ApiReference.Release,
}) {}

export class CatalogConflict extends Schema.TaggedError<
  CatalogConflict,
  { readonly brand: unique symbol }
>()("CatalogConflict", { key: Schema.String }) {}

const makePublisher = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const decodeVersion = Schema.decodeEffect(ApiReference.Version)
  const renderJson = Schema.fromJsonString(
    Schema.Struct({
      channel: ApiReference.Version,
      revision: ApiReferenceSnapshot.GitRevision,
      coreVersion: ApiReference.Release,
      release: Schema.optional(ApiReference.Release),
      files: Schema.Array(
        Schema.Struct({ path: Schema.NonEmptyString, hash: Digest.Digest }),
      ),
    }),
  )
  const encodeRender = Schema.encodeEffect(renderJson)
  const decodeRender = Schema.decodeEffect(renderJson)

  const prepareRender = Effect.fn("Publisher.prepareRender")(function* (
    dir: string,
    channels: Dataset.Manifest["channels"],
    release?: string,
  ) {
    if (!Object.keys(channels).length) {
      return yield* new InvalidRender({ path: dir, message: "No API modules" })
    }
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
        ReleaseVersion.channelOf(coreVersion) !== channel ||
        (release !== undefined && release !== coreVersion)
      ) {
        return yield* new InvalidRender({
          path: dir,
          message: "Missing or mismatched Effect release",
        })
      }
      const base = ApiReference.apiRoot(channel, release).slice(1)
      const paths = new Set(
        assets.map((name) => "api-assets/" + name.split(path.sep).join("/")),
      )
      paths.add(base + "/index.html")
      for (const { slug, modules } of group.packages) {
        const pkg = base + "/" + slug
        paths.add(pkg + "/index.html")
        for (const module of modules) {
          paths.add(pkg + "/" + module.path + "/index.html")
        }
      }
      const files = yield* Effect.forEach(
        [...paths].sort(),
        Effect.fnUntraced(function* (name) {
          const bytes = yield* fs.readFile(path.join(dir, name))
          if (!bytes.length) {
            return yield* new InvalidRender({
              path: name,
              message: "Empty render output",
            })
          }
          return { path: name, hash: Digest.digest(bytes) }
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

  const publishRender = Effect.fn("Publisher.publishRender")(function* (
    dir: string,
    channel: string,
    replaceRender: string | undefined,
  ) {
    const store = yield* PublicationStore
    const filename = (yield* decodeVersion(channel)) + ".json"
    const render = yield* decodeRender(
      yield* fs.readFileString(path.join(dir, filename)),
    )
    const base = ApiReference.apiRoot(channel, render.release).slice(1) + "/"
    if (
      render.channel !== channel ||
      ReleaseVersion.channelOf(render.coreVersion) !== channel ||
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
    const github = yield* GitHub.GitHub
    yield* github.verifyReleaseTag(channel, render.coreVersion, render.revision)
    const id = ApiReference.RenderId.make(
      Digest.digest(yield* encodeRender(render)),
    )
    const key = "catalog/" + channel + ".json"
    const { value, etag } = yield* store.catalog(key)
    const old = render.release ? value.releases[render.release] : value.current
    if (
      replaceRender !== undefined &&
      (!render.release || old !== replaceRender)
    ) {
      return yield* new CatalogConflict({ key })
    }
    if (old === id) {
      return id
    }
    if (old && render.release && replaceRender === undefined) {
      return yield* new ImmutableRelease({ release: render.release })
    }
    yield* Effect.forEach(
      render.files,
      Effect.fnUntraced(function* ({ path: name, hash }) {
        const bytes = yield* fs.readFile(path.join(dir, name))
        yield* Digest.verify(name, bytes, hash)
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

  return Publisher.of({ prepareRender, publishRender })
})

export const layer = Layer.effect(Publisher, makePublisher)

const makeObjectStore = Effect.gen(function* () {
  const store = yield* ObjectStore.ObjectStore

  const catalogJson = Schema.fromJsonString(ApiReference.Catalog)
  const decodeCatalog = Schema.decodeEffect(catalogJson)
  const encodeCatalog = Schema.encodeEffect(catalogJson)

  const catalog = Effect.fn("PublicationStore.catalog")(function* (
    key: string,
  ) {
    const object = yield* store.getObject(key)
    if (Option.isNone(object)) {
      return { value: { releases: {} } }
    }
    const { bytes, etag } = object.value
    if (!etag) {
      return yield* new ObjectStore.StorageError({
        key,
        operation: "read catalog etag",
      })
    }
    const value = yield* decodeCatalog(new TextDecoder().decode(bytes))
    return { value, etag }
  })

  const stage = Effect.fn("PublicationStore.stage")(function* (
    key: string,
    bytes: Uint8Array,
    hash: string,
  ) {
    // A pre-existing object must pass the same read-back check as a new upload.
    yield* store.putObjectIfAbsent(key, bytes)
    const object = yield* store.getObject(key)
    if (Option.isNone(object)) {
      return yield* new ObjectStore.StorageError({
        key,
        operation: "verify",
        status: 404,
      })
    }
    yield* Digest.verify(key, object.value.bytes, hash)
  })

  const commit = Effect.fn("PublicationStore.commit")(function* (
    key: string,
    value: ApiReference.Catalog,
    etag?: CatalogResult["etag"],
  ) {
    const bytes = new TextEncoder().encode(yield* encodeCatalog(value))
    const committed = yield* etag === undefined
      ? store.putObjectIfAbsent(key, bytes)
      : store.putObjectIfMatch(key, bytes, etag)
    if (!committed) {
      return yield* new CatalogConflict({ key })
    }
  })

  return PublicationStore.of({ catalog, stage, commit })
})

export const layerObjectStore = Layer.effect(PublicationStore, makeObjectStore)
