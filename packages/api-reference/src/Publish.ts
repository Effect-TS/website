import { GitRevision } from "@website/domain/ApiReferenceSnapshot"
import { Release, Version, channelOf } from "@website/domain/ApiReference"
import type { Manifest } from "./Dataset.ts"
import { CommandRunner } from "./Process.ts"
import { verifyReleaseTag } from "./ReleaseTag.ts"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Redacted,
  Schedule,
  Schema,
} from "effect"
import { AwsClient } from "aws4fetch"
import { Digest, digest, verify, IntegrityError } from "./Artifacts.ts"
import { Catalog, apiRoot, RenderId } from "./Release.ts"

const renderJson = Schema.fromJsonString(
  Schema.Struct({
    channel: Version,
    revision: GitRevision,
    coreVersion: Release,
    release: Schema.optional(Release),
    files: Schema.Array(
      Schema.Struct({ path: Schema.NonEmptyString, hash: Digest }),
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
    release: Release,
  },
) {}

export const prepareRender = Effect.fn("Publisher.prepareRender")(function* (
  dir: string,
  channels: Manifest["channels"],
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
      channelOf(coreVersion) !== channel ||
      (release !== undefined && release !== coreVersion)
    )
      return yield* new InvalidRender({
        path: dir,
        message: "Missing or mismatched Effect release",
      })
    const base = apiRoot(channel, release).slice(1)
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
        return { path: name, hash: digest(bytes) }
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

export class StorageError extends Schema.TaggedError<StorageError>()(
  "StorageError",
  {
    key: Schema.String,
    operation: Schema.String,
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
export class CatalogConflict extends Schema.TaggedError<CatalogConflict>()(
  "CatalogConflict",
  { key: Schema.String },
) {}

export class PublicationStore extends Context.Service<
  PublicationStore,
  {
    catalog(
      key: string,
    ): Effect.Effect<
      { value: Catalog; etag?: string },
      StorageError | Schema.SchemaError
    >
    stage(
      key: string,
      bytes: Uint8Array,
      hash: string,
    ): Effect.Effect<void, StorageError | IntegrityError>
    commit(
      key: string,
      value: Catalog,
      etag?: string,
    ): Effect.Effect<void, StorageError | CatalogConflict | Schema.SchemaError>
  }
>()("@website/api-reference/PublicationStore") {}

export const publishRender = Effect.fn("Publisher.publishRender")(function* (
  dir: string,
  channel: string,
) {
  const store = yield* PublicationStore
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filename = (yield* Schema.decodeEffect(Version)(channel)) + ".json"
  const render = yield* decodeRender(
    yield* fs.readFileString(path.join(dir, filename)),
  )
  const base = apiRoot(channel, render.release).slice(1) + "/"
  if (
    render.channel !== channel ||
    channelOf(render.coreVersion) !== channel ||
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
  const runner = yield* CommandRunner
  yield* verifyReleaseTag(
    runner.run,
    channel,
    render.coreVersion,
    render.revision,
  )
  const id = RenderId.make(digest(yield* encodeRender(render)))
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
      yield* verify(name, bytes, hash)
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

const catalogJson = Schema.fromJsonString(Catalog)
export const layerR2 = Layer.effect(
  PublicationStore,
  Effect.gen(function* () {
    const account = yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID")
    const bucket = yield* Config.NonEmptyString("API_REFERENCE_BUCKET")
    const signer = new AwsClient({
      accessKeyId: Redacted.value(yield* Config.Redacted("R2_ACCESS_KEY_ID")),
      secretAccessKey: Redacted.value(
        yield* Config.Redacted("R2_SECRET_ACCESS_KEY"),
      ),
      region: "auto",
      service: "s3",
    })
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.retryTransient({
        schedule: Schedule.exponential(100),
        times: 3,
      }),
    )
    const request = Effect.fn("R2.request")(function* (
      key: string,
      put?: { bytes: Uint8Array; condition: Record<string, string> },
    ) {
      const url = `https://${account}.r2.cloudflarestorage.com/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`
      const operation = put ? "PUT" : "GET"
      const signed = yield* Effect.tryPromise({
        try: () =>
          signer.sign(
            url,
            put
              ? {
                  method: "PUT",
                  body: new Uint8Array(put.bytes),
                  headers: put.condition,
                }
              : {},
          ),
        catch: (cause) => new StorageError({ key, operation: "sign", cause }),
      })
      // Use bytes so retries can replay the signed upload.
      const req = HttpClientRequest.make(operation)(signed.url, {
        headers: signed.headers,
      })
      const response = yield* client
        .execute(put ? HttpClientRequest.bodyUint8Array(req, put.bytes) : req)
        .pipe(Effect.mapError(() => new StorageError({ key, operation })))
      if (
        response.status !== 200 &&
        !(put ? response.status === 412 : response.status === 404)
      )
        return yield* new StorageError({
          key,
          operation,
          status: response.status,
        })
      return response
    })
    const catalog = Effect.fn("R2.catalog")(function* (key: string) {
      const response = yield* request(key)
      if (response.status === 404) return { value: { releases: {} } }
      const etag = response.headers.etag
      if (!etag)
        return yield* new StorageError({
          key,
          operation: "read catalog etag",
        })
      const text = yield* response.text.pipe(
        Effect.mapError(
          () => new StorageError({ key, operation: "read catalog" }),
        ),
      )
      return { value: yield* Schema.decodeEffect(catalogJson)(text), etag }
    })
    const stage = Effect.fn("R2.stage")(function* (
      key: string,
      bytes: Uint8Array,
      hash: string,
    ) {
      // A pre-existing object must pass the same read-back check as a new upload.
      yield* request(key, { bytes, condition: { "If-None-Match": "*" } })
      const check = yield* request(key)
      if (check.status === 404)
        return yield* new StorageError({
          key,
          operation: "verify",
          status: check.status,
        })
      const buffer = yield* check.arrayBuffer.pipe(
        Effect.mapError(() => new StorageError({ key, operation: "verify" })),
      )
      yield* verify(key, new Uint8Array(buffer), hash)
    })
    const commit = Effect.fn("R2.commit")(function* (
      key: string,
      value: Catalog,
      etag?: string,
    ) {
      const bytes = new TextEncoder().encode(
        yield* Schema.encodeEffect(catalogJson)(value),
      )
      const response = yield* request(key, {
        bytes,
        condition: etag ? { "If-Match": etag } : { "If-None-Match": "*" },
      })
      if (response.status === 412) return yield* new CatalogConflict({ key })
    })
    return PublicationStore.of({ catalog, stage, commit })
  }),
)

export const layerR2Live = layerR2.pipe(Layer.provide(FetchHttpClient.layer))
