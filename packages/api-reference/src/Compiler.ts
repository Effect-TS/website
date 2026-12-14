import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import type * as PlatformError from "effect/PlatformError"
import type * as Artifacts from "./Artifacts.ts"
import * as ApiReference from "./ApiReference.ts"
import * as ApiReferenceDataset from "./ApiReferenceDataset.ts"
import * as BuildInputs from "./BuildInputs.ts"
import * as CompilationCache from "./CompilationCache.ts"
import * as Dataset from "./Dataset.ts"
import * as Digest from "./Digest.ts"
import * as ModuleDocument from "./ModuleDocument.ts"
import * as Reflection from "./Reflection.ts"
import * as ReflectionSymbolResolver from "./ReflectionSymbolResolver.ts"

export class Compiler extends Context.Service<
  Compiler,
  {
    /** Compiles each channel independently. A previous store seeds only verified hits. */
    readonly compile: (
      options: CompileOptions,
    ) => Effect.Effect<CompileResult, CompileError>
  }
>()("@website/api-reference/Compiler") {}

export interface CompileOptions {
  readonly data: string
  readonly previous?: Artifacts.ArtifactStore["Service"] | undefined
}

export interface CompileResult {
  readonly manifest: Dataset.Manifest
  readonly stats: CompileStats
}

export interface CompileStats {
  readonly dataset: Digest.DatasetId
  readonly modules: number
  readonly hits: number
  /** Document bytes written, including copies promoted from another store. */
  readonly written: number
  readonly elapsedMs: number
  readonly peakRssKiB: number
}

interface LinkIndex {
  readonly ids: ReadonlySet<string>
  readonly resolveSymbolHref: (
    target: ReflectionSymbolResolver.ReflectionSymbolTarget,
  ) => string | undefined
}

interface ModuleResult {
  readonly written: number
  readonly entry: Dataset.CompiledModule
  readonly hit: boolean
}

type CompileError =
  | ApiReferenceDataset.InvalidDataset
  | DuplicateAnchor
  | ModuleConversionError
  | Digest.IntegrityError
  | PlatformError.PlatformError
  | Schema.SchemaError
type Entry = ApiReferenceDataset.ApiReferenceDatasetEntry

export class DuplicateAnchor extends Schema.TaggedError<
  DuplicateAnchor,
  { readonly brand: unique symbol }
>()("DuplicateAnchor", { module: Schema.String, anchor: Schema.String }) {}
export class ModuleConversionError extends Schema.TaggedError<
  ModuleConversionError,
  { readonly brand: unique symbol }
>()("ModuleConversionError", {
  module: Schema.String,
  cause: Schema.Defect(),
}) {}

function linkIndex(entries: ReadonlyArray<Entry>): LinkIndex {
  return {
    ids: new Set(entries.map((entry) => entry.id)),
    resolveSymbolHref: ReflectionSymbolResolver.createReflectionSymbolResolver(
      entries.map((entry) => entry.data),
    ),
  }
}

function resolver({ data }: Entry, index: LinkIndex): CompilationCache.Resolve {
  return (target) => {
    if (typeof target !== "string") {
      return index.resolveSymbolHref(target)
    }
    const { version, packageSlug } = data
    return index.ids.has(`${version}/${packageSlug}/${target}`)
      ? `/docs/${version}/api/${packageSlug}/${target}`
      : undefined
  }
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dataset = yield* Dataset.Dataset
  const cache = yield* CompilationCache.CompilationCache
  const root = new URL("../../../", import.meta.url)
  const inputs = yield* Effect.forEach(
    BuildInputs.compiler,
    Effect.fnUntraced(function* (file) {
      const source = yield* path.fromFileUrl(new URL(file, root))
      return Digest.digest(yield* fs.readFile(source))
    }),
    { concurrency: 4 },
  )
  const compilerId = Digest.digest(inputs.join(""))
  const encodeDocument = Schema.encodeEffect(ModuleDocument.documentJson)
  const decodeDocument = Schema.decodeUnknownEffect(
    ModuleDocument.ModuleDocument,
  )

  const convert = Effect.fn("Compiler.convert")(function* (
    entry: Entry,
    resolve: CompilationCache.Resolve,
  ) {
    const {
      id,
      data: { modulePath },
    } = entry
    const lookups = new Map<string, CompilationCache.Lookup>()
    const track = (target: CompilationCache.Target) => {
      const href = resolve(target)
      lookups.set(JSON.stringify(target), { target, href: href ?? null })
      return href
    }
    const reflection = yield* Reflection.loadReflection(entry)
    const view = yield* Effect.try({
      try: () =>
        ApiReference.ApiReference.moduleView(reflection, {
          modulePath,
          moduleHref: track,
          resolveSymbolHref: ({ packageName, packagePath, qualifiedName }) =>
            track({ packageName, packagePath, qualifiedName }),
        }),
      catch: (cause) => new ModuleConversionError({ module: id, cause }),
    })
    const anchors = new Set<string>()
    for (const group of view.groups) {
      for (const { anchor } of group.declarations) {
        if (anchors.has(anchor)) {
          return yield* new DuplicateAnchor({ module: id, anchor })
        }
        anchors.add(anchor)
      }
    }
    return {
      bytes: yield* encodeDocument(yield* decodeDocument(view)),
      lookups: [...lookups.values()],
    }
  })

  const compileModule = Effect.fn("Compiler.compileModule")(function* (
    entry: Entry,
    index: LinkIndex,
    previous: CompileOptions["previous"],
  ) {
    const { id, data, packageSource } = entry
    yield* Effect.annotateCurrentSpan({ module: id })
    // Older snapshots have only the raw byte hash. Newer ones also identify
    // equivalent renderer inputs across revisions and TypeDoc ID shifts.
    const key =
      "inputs/" +
      Digest.digest(
        JSON.stringify([
          compilerId,
          id,
          entry.fingerprint ?? data.reflectionDigest,
        ]),
      )
    const resolve = resolver(entry, index)
    const cached = yield* cache.lookup(key, resolve, previous)
    const stored = yield* Option.match(cached, {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.gen(function* () {
          const { bytes, lookups } = yield* convert(entry, resolve)
          return yield* cache.save(key, bytes, lookups)
        }),
    })
    return {
      entry: { data, packageSource, digest: stored.digest },
      written: stored.written,
      hit: Option.isSome(cached),
    }
  })

  const compile = Effect.fn("Compiler.compile")(
    function* ({ data, previous }: CompileOptions) {
      const started = yield* Clock.currentTimeMillis
      const entries = yield* ApiReferenceDataset.loadApiReferenceDataset(data)
      if (!entries.length) {
        return yield* new ApiReferenceDataset.InvalidDataset({
          message: "Empty API dataset: " + data,
        })
      }
      if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
        return yield* new ApiReferenceDataset.InvalidDataset({
          message: "Duplicate API module path",
        })
      }
      const results: Array<ModuleResult> = []
      for (const group of Map.groupBy(
        entries,
        (entry) => entry.data.version,
      ).values()) {
        const index = linkIndex(group)
        const modules = yield* Effect.forEach(
          group,
          (entry) => compileModule(entry, index, previous),
          { concurrency: 4 },
        )
        results.push(...modules)
      }
      const { manifest, id } = yield* dataset.save(
        results.map((result) => result.entry),
      )
      const stats = {
        dataset: id,
        modules: entries.length,
        hits: results.filter((result) => result.hit).length,
        written: results.reduce((total, result) => total + result.written, 0),
        elapsedMs: (yield* Clock.currentTimeMillis) - started,
        peakRssKiB: process.resourceUsage().maxRSS,
      }
      yield* Effect.annotateCurrentSpan(stats)
      return { manifest, stats }
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  )

  return Compiler.of({ compile })
})

export const layer = Layer.effect(Compiler, make).pipe(
  Layer.provide(Layer.merge(CompilationCache.layer, Dataset.layer)),
)
