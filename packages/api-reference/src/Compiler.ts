import { EffectRepository } from "@website/domain/ApiReference"
import { Manifest, manifestJson } from "./Dataset.ts"
import { Clock, Effect, FileSystem, Option, Path, Schema, Stream } from "effect"
import { ApiReference } from "./ApiReference.ts"
import {
  loadApiReferenceDataset,
  InvalidDataset,
  type ApiReferenceDatasetEntry,
} from "./ApiReferenceDataset.ts"
import {
  ArtifactStore,
  Digest,
  ModuleDigest,
  DatasetId,
  ModuleDocument,
  digest,
  objectKey,
  documentJson,
} from "./Artifacts.ts"
import { loadReflection } from "./Reflection.ts"
import { createReflectionSymbolResolver } from "./ReflectionSymbolResolver.ts"

export class DuplicateAnchor extends Schema.TaggedError<DuplicateAnchor>()(
  "DuplicateAnchor",
  { module: Schema.String, anchor: Schema.String },
) {}
export class ModuleConversionError extends Schema.TaggedError<ModuleConversionError>()(
  "ModuleConversionError",
  { module: Schema.String, cause: Schema.Defect() },
) {}

const compilerId = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const inputs = yield* Effect.forEach(
    [
      "Compiler.ts",
      "Fingerprint.ts",
      "Artifacts.ts",
      "SourceLocation.ts",
      "Dataset.ts",
      "../../domain/src/ApiReferenceSnapshot.ts",
      "ApiReference.ts",
      "CodeSnippet.ts",
      "Reflection.ts",
      "ReflectionSymbolResolver.ts",
      "ApiReferenceDataset.ts",
      "../../domain/src/ApiReference.ts",
      "../../../pnpm-lock.yaml",
    ],
    Effect.fnUntraced(function* (file) {
      const source = yield* path.fromFileUrl(new URL(file, import.meta.url))
      return digest(yield* fs.readFile(source))
    }),
    { concurrency: 4 },
  )
  return digest(inputs.join(""))
})

function linkIndex(entries: ReadonlyArray<ApiReferenceDatasetEntry>) {
  const modules = entries.map((entry) => entry.data)
  const ids = new Set(entries.map((entry) => entry.id))
  return {
    ids,
    resolveSymbolHref: createReflectionSymbolResolver(modules),
  }
}

const Target = Schema.Union([
  Schema.String,
  Schema.Struct({
    packageName: Schema.String,
    packagePath: Schema.String,
    qualifiedName: Schema.String,
  }),
])
type Target = typeof Target.Type
const Lookup = Schema.Struct({
  target: Target,
  href: Schema.NullOr(Schema.String),
})
type Lookup = typeof Lookup.Type
const RecordJson = Schema.fromJsonString(
  Schema.Struct({
    digest: ModuleDigest,
    lookups: Schema.Array(Lookup),
    checksum: Digest,
  }),
)
const decodeRecord = Schema.decodeOption(RecordJson)
const encodeRecord = Schema.encodeEffect(RecordJson)
const checksum = (
  key: string,
  hash: ModuleDigest,
  lookups: ReadonlyArray<Lookup>,
) => digest(JSON.stringify([key, hash, lookups]))

const encodeDocument = Schema.encodeEffect(documentJson)
const decodeDocument = Schema.decodeUnknownEffect(ModuleDocument)
const encodeManifest = Schema.encodeEffect(manifestJson)
const convert = Effect.fn("ApiReference.convert")(function* (
  entry: ApiReferenceDatasetEntry,
  resolve: (target: Target) => string | undefined,
) {
  const {
    id,
    data: { modulePath },
  } = entry
  const lookups = new Map<string, Lookup>()
  const track = (target: Target) => {
    const href = resolve(target)
    lookups.set(JSON.stringify(target), { target, href: href ?? null })
    return href
  }
  const reflection = yield* loadReflection(entry)
  const view = yield* Effect.try({
    try: () =>
      ApiReference.moduleView(reflection, {
        modulePath,
        moduleHref: track,
        resolveSymbolHref: ({ packageName, packagePath, qualifiedName }) =>
          track({ packageName, packagePath, qualifiedName }),
      }),
    catch: (cause) => new ModuleConversionError({ module: id, cause }),
  })
  const anchors = new Set<string>()
  for (const group of view.groups)
    for (const { anchor } of group.declarations) {
      if (anchors.has(anchor))
        return yield* new DuplicateAnchor({ module: id, anchor })
      anchors.add(anchor)
    }
  return {
    bytes: yield* encodeDocument(yield* decodeDocument(view)),
    lookups: [...lookups.values()],
  }
})

const readCached = Effect.fnUntraced(function* (
  cache: ArtifactStore["Service"],
  key: string,
  resolve: (target: Target) => string | undefined,
) {
  const previous = yield* cache.read(key)
  if (Option.isNone(previous)) return
  const record = decodeRecord(previous.value)
  if (Option.isNone(record)) return
  const { digest: hash, lookups, checksum: expected } = record.value
  if (expected !== checksum(key, hash, lookups)) return
  for (const { target, href } of lookups)
    if ((resolve(target) ?? null) !== href) return
  const bytes = yield* cache.read(objectKey(hash))
  if (Option.isNone(bytes) || digest(bytes.value) !== hash) return
  return { hash, bytes: bytes.value, record: previous.value }
})

const compileModule = Effect.fn("ApiReference.compileModule")(function* (
  entry: ApiReferenceDatasetEntry,
  compiler: Digest,
  index: ReturnType<typeof linkIndex>,
  cache: ArtifactStore["Service"],
) {
  const store = yield* ArtifactStore
  const { id, data } = entry
  yield* Effect.annotateCurrentSpan({ module: id })
  const key =
    "inputs/" +
    digest(
      JSON.stringify([
        compiler,
        id,
        entry.fingerprint ?? data.reflectionDigest,
      ]),
    )
  const resolve = (target: Target) => {
    if (typeof target !== "string") return index.resolveSymbolHref(target)
    const { version, packageSlug } = data
    return index.ids.has(`${version}/${packageSlug}/${target}`)
      ? `/docs/${version}/api/${packageSlug}/${target}`
      : undefined
  }
  const cached = yield* readCached(cache, key, resolve)
  if (cached) {
    if (cache !== store) {
      yield* store.write(objectKey(cached.hash), cached.bytes)
      yield* store.write(key, cached.record)
    }
    return {
      entry: {
        id,
        data,
        packageSource: entry.packageSource,
        digest: cached.hash,
      },
      hit: true,
      written: cache === store ? 0 : Buffer.byteLength(cached.bytes),
    }
  }
  const { bytes, lookups } = yield* convert(entry, resolve)
  const hash = ModuleDigest.make(digest(bytes))
  const object = objectKey(hash)
  const existing = yield* store.read(object)
  const fresh = Option.isNone(existing) || existing.value !== bytes
  if (fresh) yield* store.write(object, bytes)
  yield* store.write(
    key,
    yield* encodeRecord({
      digest: hash,
      lookups,
      checksum: checksum(key, hash, lookups),
    }),
  )
  return {
    entry: { id, data, packageSource: entry.packageSource, digest: hash },
    hit: false,
    written: fresh ? Buffer.byteLength(bytes) : 0,
  }
})

export const compile = Effect.fn("ApiReference.compile")(function* (
  data: string,
  previous?: ArtifactStore["Service"],
) {
  const started = yield* Clock.currentTimeMillis
  const store = yield* ArtifactStore
  const [entries, compiler] = yield* Effect.all(
    [loadApiReferenceDataset(data), compilerId],
    { concurrency: 2 },
  )
  if (!entries.length)
    return yield* new InvalidDataset({ message: "Empty API dataset: " + data })
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length)
    return yield* new InvalidDataset({ message: "Duplicate API module path" })
  const results = yield* Stream.fromIterable(
    Map.groupBy(entries, (e) => e.data.version).values(),
  ).pipe(
    Stream.flatMap((group) => {
      const index = linkIndex(group)
      return Stream.fromIterable(group).pipe(
        Stream.mapEffect(
          (entry) => compileModule(entry, compiler, index, previous ?? store),
          {
            concurrency: 4,
          },
        ),
      )
    }),
    Stream.runCollect,
  )
  const byVersion = Map.groupBy(results, ({ entry }) => entry.data.version)
  const channels = Object.fromEntries(
    Array.from(byVersion, ([version, group]) => {
      const packages = Array.from(
        Map.groupBy(group, ({ entry }) => entry.data.packageSlug),
        ([slug, modules]) => {
          const { data, packageSource } = modules[0]!.entry
          return {
            slug,
            name: data.packageName,
            version: data.packageVersion,
            description: data.packageDescription,
            npmUrl: data.packageNpmUrl,
            source: packageSource,
            modules: modules.map(({ entry }) => ({
              path: entry.data.modulePath,
              digest: entry.digest,
            })),
          }
        },
      )
      return [
        version,
        {
          repository: EffectRepository,
          revision: group[0]!.entry.data.revision,
          release: packages.find((pkg) => pkg.name === "effect")?.version,
          packages,
        },
      ]
    }),
  )
  const manifest = yield* Schema.decodeUnknownEffect(Manifest)({
    format: 3,
    channels,
  })
  const bytes = yield* encodeManifest(manifest)
  const dataset = DatasetId.make(digest(bytes))
  yield* store.write(`datasets/${dataset}.json`, bytes)
  const stats = {
    dataset,
    modules: entries.length,
    hits: results.filter((result) => result.hit).length,
    written: results.reduce((total, result) => total + result.written, 0),
    elapsedMs: (yield* Clock.currentTimeMillis) - started,
    peakRssKiB: process.resourceUsage().maxRSS,
  }
  yield* Effect.annotateCurrentSpan(stats)
  return { manifest, stats }
})
