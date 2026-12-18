import * as Domain from "@website/domain/ApiReference"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Arr from "effect/Array"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
import type * as PlatformError from "effect/PlatformError"
import * as Schema from "effect/Schema"
import * as Zlib from "node:zlib"
import * as ArchiveData from "./ArchiveData.ts"
import * as Artifacts from "./Artifacts.ts"
import * as Dataset from "./Dataset.ts"
import * as Digest from "./Digest.ts"
import * as GitHub from "./GitHub.ts"
import * as ObjectStore from "./ObjectStore.ts"

export interface PublishArchiveOptions {
  /** Plain export directory written by the archive exporter. */
  readonly data: string
  /** Exact Effect release, such as `4.2.0`. */
  readonly release: string
  /** Compiled store holding the input dataset and module documents. */
  readonly store: string
  /** Compiled dataset ID the export was made from. */
  readonly dataset: string
  /** Archive dataset ID the release pointer must still name to be replaced. */
  readonly replaceDataset?: string | undefined
  /**
   * Publish only when the release has no pointer yet. Any valid existing
   * pointer, including one a concurrent publisher writes first, makes this a
   * no-op that returns the dataset it names. A malformed pointer still fails.
   * Not allowed with `replaceDataset`.
   */
  readonly ifAbsent?: boolean | undefined
}

export class ArchivePublisher extends Context.Service<
  ArchivePublisher,
  {
    /**
     * Verifies a plain archive export against the compiled dataset and the
     * Effect release tag, uploads gzip module objects by path and the gzip
     * index, then creates or replaces the release pointer last. Returns the
     * archive dataset ID.
     *
     * Every object key contains the archive dataset ID, so uploads are
     * create-only and an existing object must decompress to the same bytes.
     * Publishing the same dataset again is a no-op. Replacing a release that
     * already has a pointer requires the dataset ID it currently names. With
     * `ifAbsent`, any valid existing pointer is kept and its dataset returned.
     */
    readonly publishArchive: (
      options: PublishArchiveOptions,
    ) => Effect.Effect<
      ArchiveData.HexSha256,
      PublishArchiveError,
      ObjectStore.ObjectStore | GitHub.GitHub
    >
  }
>()("@website/api-reference/ArchivePublisher") {}

export class InvalidArchive extends Schema.TaggedError<
  InvalidArchive,
  { readonly brand: unique symbol }
>()("InvalidArchive", {
  path: Schema.String,
  message: Schema.String,
}) {}

/** Options that cannot be combined. */
export class InvalidOptions extends Schema.TaggedError<
  InvalidOptions,
  { readonly brand: unique symbol }
>()("InvalidOptions", {
  message: Schema.String,
}) {}

/** The release already has a different pointer and no matching `replaceDataset` was given. */
export class ArchiveExists extends Schema.TaggedError<
  ArchiveExists,
  { readonly brand: unique symbol }
>()("ArchiveExists", {
  release: Schema.String,
  dataset: Schema.String,
}) {}

/** The pointer is not the one the caller expected, or changed during publication. */
export class PointerConflict extends Schema.TaggedError<
  PointerConflict,
  { readonly brand: unique symbol }
>()("PointerConflict", {
  key: Schema.String,
  expected: Schema.optional(Schema.String),
  actual: Schema.optional(Schema.String),
}) {}

export type PublishArchiveError =
  | InvalidOptions
  | InvalidArchive
  | ArchiveExists
  | PointerConflict
  | Digest.IntegrityError
  | Dataset.ReleaseMismatch
  | Artifacts.ReadError
  | GitHub.GitHubError
  | GitHub.InvalidReleaseTag
  | ObjectStore.StorageError
  | PlatformError.PlatformError
  | Schema.SchemaError

const CONCURRENCY = 8
// Reject fields the archive schemas do not know, so uploaded documents and
// entries hold nothing beyond what matched the compiled dataset.
const strict = { onExcessProperty: "error" } as const

const gzip = (bytes: Uint8Array) =>
  Effect.callback<Uint8Array, InvalidArchive>((resume) => {
    Zlib.gzip(bytes, { level: 4 }, (error, result) =>
      resume(
        error
          ? Effect.fail(
              new InvalidArchive({ path: "gzip", message: error.message }),
            )
          : Effect.succeed(new Uint8Array(result)),
      ),
    )
  })

/** Decompress an existing object, reading at most `limit` bytes. */
const gunzip = (key: string, bytes: Uint8Array, limit: number) =>
  Effect.callback<Uint8Array, Digest.IntegrityError>((resume) => {
    Zlib.gunzip(
      bytes,
      { maxOutputLength: Math.max(limit, 1) },
      (error, result) =>
        resume(
          error
            ? Effect.fail(
                new Digest.IntegrityError({
                  key,
                  expected: `gzip of ${limit} bytes`,
                  actual:
                    Predicate.hasProperty(error, "code") &&
                    error.code === "ERR_BUFFER_TOO_LARGE"
                      ? "larger output"
                      : `invalid gzip (${error.message})`,
                }),
              )
            : Effect.succeed(new Uint8Array(result)),
        ),
    )
  })

/** Compare values as JSON would: key order and undefined properties do not matter. */
const sameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, i) => sameJson(value, b[i]))
    )
  }
  if (!Predicate.isObject(a) || !Predicate.isObject(b)) {
    return false
  }
  const keys = (value: object) =>
    Object.entries(value).filter(([, field]) => field !== undefined)
  const left = keys(a)
  return (
    left.length === keys(b).length &&
    left.every(
      ([key, value]) =>
        Object.hasOwn(b, key) &&
        sameJson(value, (b as Record<string, unknown>)[key]),
    )
  )
}

const decodeRelease = Schema.decodeEffect(Domain.Release)
const decodeDatasetId = Schema.decodeEffect(ArchiveData.HexSha256)

const isPublished = (
  pointer: ArchiveData.ReleasePointer,
  dataset: string,
): boolean =>
  pointer.dataset === dataset &&
  pointer.encoding === "gzip" &&
  pointer.layout === "by-path"

/**
 * An immutable object to create. `plainSize` marks a gzip body; an existing
 * object then counts as equal when it decompresses to the same `digest`.
 */
interface Upload {
  readonly key: string
  readonly body: Uint8Array
  readonly digest: string
  readonly plainSize?: number | undefined
}

const makeArchivePublisher = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const decoder = new TextDecoder("utf-8", { fatal: true })

  const decodeText = (key: string, bytes: Uint8Array) =>
    Effect.try({
      try: () => decoder.decode(bytes),
      catch: () =>
        new InvalidArchive({ path: key, message: "Not valid UTF-8" }),
    })

  /** Every regular file below `root`, refusing links anywhere in the tree. */
  const listExport = Effect.fnUntraced(function* (data: string) {
    // Resolving drops a trailing slash, which would make lstat follow a link.
    const root = path.resolve(data)
    const notPlain = (where: string, type: string) =>
      new InvalidArchive({
        path: where,
        message: `Unexpected ${type} in the export`,
      })
    const rootInfo = yield* fs.lstat(root)
    if (rootInfo.type !== "Directory") {
      return yield* notPlain(root, rootInfo.type)
    }
    const files = new Set<string>()
    for (const entry of yield* fs.readDirectory(root, { recursive: true })) {
      const info = yield* fs.lstat(path.join(root, entry))
      const key = entry.split(path.sep).join("/")
      if (info.type === "File") {
        files.add(key)
      } else if (info.type !== "Directory") {
        return yield* notPlain(key, info.type)
      }
    }
    return files
  })

  const readPointer = Effect.fnUntraced(function* (
    store: ObjectStore.ObjectStore["Service"],
    key: string,
  ) {
    const object = yield* store.getObject(key)
    if (Option.isNone(object)) {
      return Option.none()
    }
    const { bytes, etag } = object.value
    if (!etag) {
      return yield* new ObjectStore.StorageError({
        key,
        operation: "read pointer etag",
      })
    }
    const pointer = yield* ArchiveData.decodeReleasePointer(
      yield* decodeText(key, bytes),
    )
    return Option.some({ pointer, etag })
  })

  const publishArchive = Effect.fn("ArchivePublisher.publishArchive")(
    function* (options: PublishArchiveOptions) {
      const store = yield* ObjectStore.ObjectStore
      const github = yield* GitHub.GitHub
      const ifAbsent = options.ifAbsent === true
      if (ifAbsent && options.replaceDataset !== undefined) {
        return yield* new InvalidOptions({
          message: "ifAbsent and replaceDataset are mutually exclusive",
        })
      }
      const release = yield* decodeRelease(options.release)
      const replaceDataset =
        options.replaceDataset === undefined
          ? undefined
          : yield* decodeDatasetId(options.replaceDataset)
      const channel = ReleaseVersion.channelOf(release)
      const invalid = (key: string, message: string) =>
        new InvalidArchive({ path: path.join(options.data, key), message })

      // Every file must be read below, so anything left over is unexpected.
      const files = yield* listExport(options.data)
      const used = new Set<string>()
      const read = Effect.fnUntraced(function* (key: string) {
        if (!files.has(key)) {
          return yield* invalid(key, "Missing from the export")
        }
        used.add(key)
        return yield* fs.readFile(path.join(options.data, key))
      })
      const readVerified = Effect.fnUntraced(function* (
        key: string,
        digest: string,
      ) {
        const bytes = yield* read(key)
        yield* Digest.verify(key, bytes, digest)
        return { bytes, text: yield* decodeText(key, bytes) }
      })

      // The export pointer and index name the archive dataset. Both are plain.
      const pointerKey = ArchiveData.releasePointerKey(channel, release)
      const exportPointer = yield* ArchiveData.decodeReleasePointer(
        yield* decodeText(pointerKey, yield* read(pointerKey)),
      )
      if (
        exportPointer.encoding !== undefined ||
        exportPointer.layout !== undefined
      ) {
        return yield* invalid(pointerKey, "Expected a plain export")
      }
      const archiveDataset = exportPointer.dataset
      const indexKey = ArchiveData.datasetKey(archiveDataset)
      const indexFile = yield* readVerified(indexKey, archiveDataset)
      const index = yield* ArchiveData.decodeArchiveDataset(
        indexFile.text,
        strict,
      )

      // The compiled manifest is the trusted source of revision, entries and
      // documents. Snippet HTML is trusted from the build that wrote it.
      const dataset = yield* Dataset.Dataset.pipe(
        Effect.provide(
          Dataset.layer.pipe(
            Layer.provide(Artifacts.layerLocal(options.store)),
          ),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      )
      const channels = yield* Dataset.releaseChannels(
        yield* dataset.load(options.dataset),
        release,
      )
      const revision = channels[channel]?.revision
      const entries = Dataset.moduleEntries(channels)
      if (
        revision === undefined ||
        index.channel !== channel ||
        index.release !== release ||
        !sameJson(index.entries, entries)
      ) {
        return yield* invalid(
          indexKey,
          "Index does not match the compiled dataset",
        )
      }

      // Verify each module object once, then keep its gzip body for upload.
      const objectDigest = (id: string) => index.objects[id] ?? ""
      const byDigest = Arr.groupBy(entries, (entry) => objectDigest(entry.id))
      const assetKeys = new Set<string>()
      const modules = new Map<string, Upload>()
      yield* Effect.forEach(
        Object.entries(byDigest),
        Effect.fnUntraced(function* ([digest, shared]) {
          const key = ArchiveData.objectKey(digest)
          const { bytes, text } = yield* readVerified(key, digest)
          const object = yield* ArchiveData.decodeArchiveObject(text, strict)
          for (const entry of shared) {
            const document = yield* dataset.readDocument(
              entry,
              Domain.apiRoot(channel, release),
            )
            if (!sameJson(object.document, document)) {
              return yield* invalid(
                key,
                `Module ${entry.id} does not match the compiled document`,
              )
            }
          }
          for (const html of Object.values(object.snippets)) {
            for (const asset of ArchiveData.assetReferences(html)) {
              if (!ArchiveData.isAssetKey(asset)) {
                return yield* invalid(key, `Unpublishable asset ${asset}`)
              }
              assetKeys.add(asset)
            }
          }
          modules.set(digest, {
            key,
            body: yield* gzip(bytes),
            digest,
            plainSize: bytes.byteLength,
          })
        }),
        { concurrency: CONCURRENCY, discard: true },
      )

      // Publish exactly the assets the snippets reference.
      const assets: Array<Upload> = []
      for (const key of [...assetKeys].sort()) {
        const body = yield* read(key)
        if (body.byteLength === 0) {
          return yield* invalid(key, "Empty asset")
        }
        assets.push({ key, body, digest: Digest.digest(body) })
      }
      for (const file of files) {
        if (!used.has(file)) {
          return yield* invalid(file, "Unexpected file in the export")
        }
      }

      yield* github.verifyReleaseTag(channel, release, revision)

      const current = yield* readPointer(store, pointerKey)
      if (Option.isSome(current)) {
        const { pointer } = current.value
        if (isPublished(pointer, archiveDataset)) {
          return archiveDataset
        }
        // An automatic run keeps whatever an earlier publication wrote.
        if (ifAbsent) {
          return pointer.dataset
        }
        if (replaceDataset === undefined) {
          return yield* new ArchiveExists({ release, dataset: pointer.dataset })
        }
        if (pointer.dataset !== replaceDataset) {
          return yield* new PointerConflict({
            key: pointerKey,
            expected: replaceDataset,
            actual: pointer.dataset,
          })
        }
      } else if (replaceDataset !== undefined) {
        return yield* new PointerConflict({
          key: pointerKey,
          expected: replaceDataset,
        })
      }

      /**
       * Every key contains the archive dataset ID or a content name, so an
       * existing object must hold the same content. Gzip bodies compare
       * decompressed, since another encoder can compress them differently.
       */
      const putImmutable = Effect.fnUntraced(function* (upload: Upload) {
        const { key, body, digest, plainSize } = upload
        if (yield* store.putObjectIfAbsent(key, body)) {
          return
        }
        const existing = yield* store.getObject(key)
        if (Option.isNone(existing)) {
          return yield* new ObjectStore.StorageError({
            key,
            operation: "verify",
            status: 404,
          })
        }
        const stored =
          plainSize === undefined
            ? existing.value.bytes
            : yield* gunzip(key, existing.value.bytes, plainSize)
        yield* Digest.verify(key, stored, digest)
      })

      yield* Effect.forEach(
        [
          ...assets,
          ...index.entries.map((entry): Upload => {
            const staged = modules.get(objectDigest(entry.id))!
            return {
              ...staged,
              key: ArchiveData.modulePathKey(archiveDataset, entry.id) + ".gz",
            }
          }),
        ],
        putImmutable,
        { concurrency: CONCURRENCY, discard: true },
      )
      yield* putImmutable({
        key: indexKey + ".gz",
        body: yield* gzip(indexFile.bytes),
        digest: archiveDataset,
        plainSize: indexFile.bytes.byteLength,
      })

      const next = new TextEncoder().encode(
        yield* ArchiveData.encodeReleasePointer({
          format: ArchiveData.ARCHIVE_FORMAT,
          dataset: archiveDataset,
          encoding: "gzip",
          layout: "by-path",
        }),
      )
      const written = Option.isSome(current)
        ? yield* store.putObjectIfMatch(pointerKey, next, current.value.etag)
        : yield* store.putObjectIfAbsent(pointerKey, next)
      if (!written) {
        // A concurrent publisher of the same dataset reached the same state.
        const raced = yield* readPointer(store, pointerKey)
        if (ifAbsent && Option.isSome(raced)) {
          return raced.value.pointer.dataset
        }
        if (
          Option.isNone(raced) ||
          !isPublished(raced.value.pointer, archiveDataset)
        ) {
          return yield* new PointerConflict({
            key: pointerKey,
            expected: Option.match(current, {
              onNone: () => undefined,
              onSome: ({ pointer }) => pointer.dataset,
            }),
            actual: Option.match(raced, {
              onNone: () => undefined,
              onSome: ({ pointer }) => pointer.dataset,
            }),
          })
        }
      }
      return archiveDataset
    },
  )

  return ArchivePublisher.of({ publishArchive })
})

export const layer = Layer.effect(ArchivePublisher, makeArchivePublisher)
