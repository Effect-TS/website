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
  Manifest,
  ModuleDocument,
  digest,
  objectKey,
  documentJson,
  manifestJson,
  mapDocumentation,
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
      "Artifacts.ts",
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
  const links = digest(
    JSON.stringify(
      modules.map((m) => [
        m.packageName,
        m.packageSlug,
        m.modulePath,
        m.sourcePath,
      ]),
    ),
  )
  const ids = new Set(entries.map((entry) => entry.id))
  return {
    links,
    ids,
    resolveSymbolHref: createReflectionSymbolResolver(modules),
  }
}

const encodeDocument = Schema.encodeEffect(documentJson)
const decodeDocument = Schema.decodeUnknownEffect(ModuleDocument)
const encodeManifest = Schema.encodeEffect(manifestJson)
const convert = Effect.fn("ApiReference.convert")(function* (
  entry: ApiReferenceDatasetEntry,
  index: ReturnType<typeof linkIndex>,
) {
  const {
    id,
    data: { modulePath, version, packageSlug, revision },
  } = entry
  const reflection = yield* loadReflection(entry)
  const view = yield* Effect.try({
    try: () =>
      ApiReference.moduleView(reflection, {
        modulePath,
        moduleHref: (target) =>
          index.ids.has(`${version}/${packageSlug}/${target}`)
            ? `/docs/${version}/api/${packageSlug}/${target}`
            : undefined,
        resolveSymbolHref: index.resolveSymbolHref,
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
  const prefix = `https://github.com/Effect-TS/effect/blob/${revision}/`
  const document = yield* decodeDocument(view)
  return yield* encodeDocument(
    mapDocumentation(document, ({ sourceUrl }) =>
      sourceUrl?.startsWith(prefix)
        ? { sourcePath: sourceUrl.slice(prefix.length), sourceUrl: undefined }
        : {},
    ),
  )
})

const compileModule = Effect.fn("ApiReference.compileModule")(function* (
  entry: ApiReferenceDatasetEntry,
  compiler: Digest,
  index: ReturnType<typeof linkIndex>,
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
        data.revision,
        data.reflectionDigest,
        index.links,
      ]),
    )
  const previous = yield* store.read(key)
  if (Option.isSome(previous) && Schema.is(Digest)(previous.value)) {
    const bytes = yield* store.read(objectKey(previous.value))
    if (Option.isSome(bytes) && digest(bytes.value) === previous.value) {
      return {
        entry: { id, data, digest: previous.value },
        hit: true,
        written: 0,
      }
    }
  }
  const bytes = yield* convert(entry, index)
  const hash = digest(bytes)
  const object = objectKey(hash)
  const existing = yield* store.read(object)
  const fresh = Option.isNone(existing) || existing.value !== bytes
  if (fresh) yield* store.write(object, bytes)
  yield* store.write(key, hash)
  return {
    entry: { id, data, digest: hash },
    hit: false,
    written: fresh ? Buffer.byteLength(bytes) : 0,
  }
})

export const compile = Effect.fn("ApiReference.compile")(function* (
  data: string,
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
        Stream.mapEffect((entry) => compileModule(entry, compiler, index), {
          concurrency: 4,
        }),
      )
    }),
    Stream.runCollect,
  )
  const manifest = yield* Schema.decodeUnknownEffect(Manifest)({
    format: 2,
    entries: results.map((result) => result.entry),
  })
  const bytes = yield* encodeManifest(manifest)
  const dataset = digest(bytes)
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
