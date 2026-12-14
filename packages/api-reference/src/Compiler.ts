import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import type * as PlatformError from "effect/PlatformError"
import * as Artifacts from "./Artifacts.ts"
import * as ApiReference from "./ApiReference.ts"
import * as CompilationCache from "./CompilationCache.ts"
import * as Dataset from "./Dataset.ts"
import type * as Digest from "./Digest.ts"
import * as Reflection from "./Reflection.ts"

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
  /** Distinct TypeDoc symbol targets per module, including replayed lookups. */
  readonly symbols: SymbolDiagnostics
}

interface SymbolLookup {
  readonly target: Reflection.SymbolTarget
  readonly status: Reflection.SymbolResolution["_tag"]
}

interface SymbolDiagnostics {
  readonly counts: Readonly<Record<SymbolLookup["status"], number>>
  readonly examples: ReadonlyArray<SymbolLookup & { readonly module: string }>
}

interface ModuleResult {
  readonly written: number
  readonly entry: Dataset.CompiledModule
  readonly hit: boolean
  readonly symbols: ReadonlyArray<SymbolLookup>
  readonly id: string
}

type CompileError =
  | Reflection.ReflectionError
  | DuplicateAnchor
  | ModuleConversionError
  | Digest.IntegrityError
  | PlatformError.PlatformError
  | Schema.SchemaError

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

function summarizeSymbols(
  results: ReadonlyArray<ModuleResult>,
): SymbolDiagnostics {
  const counts = {
    Resolved: 0,
    External: 0,
    InvalidPath: 0,
    Missing: 0,
    Ambiguous: 0,
  }
  const examples: Array<SymbolLookup & { readonly module: string }> = []
  for (const { id, symbols } of results) {
    for (const lookup of symbols) {
      counts[lookup.status]++
      if (
        lookup.status !== "Resolved" &&
        lookup.status !== "External" &&
        examples.length < 5
      ) {
        examples.push({ module: id, ...lookup })
      }
    }
  }
  return { counts, examples }
}

const make = Effect.gen(function* () {
  const reflections = yield* Reflection.Reflection
  const dataset = yield* Dataset.Dataset
  const cache = yield* CompilationCache.make
  const encodeDocument = Schema.encodeEffect(Dataset.documentJson)
  const decodeDocument = Schema.decodeUnknownEffect(Dataset.ModuleDocument)

  const convert = Effect.fn("Compiler.convert")(function* (
    entry: Reflection.Entry,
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
    const reflection = yield* reflections.loadReflection(entry)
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
    for (const group of view.groups) {
      if (anchors.has(group.slug)) {
        return yield* new DuplicateAnchor({ module: id, anchor: group.slug })
      }
      anchors.add(group.slug)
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
    entry: Reflection.Entry,
    links: Reflection.LinkResolver,
    previous: CompileOptions["previous"],
  ) {
    const { id, data, packageSource } = entry
    yield* Effect.annotateCurrentSpan({ module: id })
    // Older snapshots have only the raw byte hash. Newer ones also identify
    // equivalent renderer inputs across revisions and TypeDoc ID shifts.
    const key = cache.keyFor(id, entry.fingerprint ?? data.reflectionDigest)
    const symbols = new Map<string, SymbolLookup>()
    const resolve: CompilationCache.Resolve = (target) => {
      if (typeof target === "string") {
        return links.resolveModule(data.packageSlug, target)
      }
      const result = links.resolveSymbol(target)
      symbols.set(JSON.stringify(target), { target, status: result._tag })
      return result._tag === "Resolved" ? result.href : undefined
    }
    const cached = yield* cache.lookup(key, resolve, previous)
    const stored = yield* Option.match(cached, {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.gen(function* () {
          // A rejected record may have replayed only a prefix of its lookups.
          symbols.clear()
          const { bytes, lookups } = yield* convert(entry, resolve)
          return yield* cache.save(key, bytes, lookups)
        }),
    })
    return {
      entry: { data, packageSource, digest: stored.digest },
      written: stored.written,
      hit: Option.isSome(cached),
      id,
      symbols: [...symbols.values()],
    }
  })

  const compile = Effect.fn("Compiler.compile")(function* ({
    data,
    previous,
  }: CompileOptions) {
    const started = yield* Clock.currentTimeMillis
    const entries = yield* reflections.loadEntries(data)
    const results: Array<ModuleResult> = []
    for (const [channel, group] of Map.groupBy(
      entries,
      (entry) => entry.data.version,
    )) {
      const links = Reflection.createLinkResolver(channel, group)
      const modules = yield* Effect.forEach(
        group,
        (entry) => compileModule(entry, links, previous),
        { concurrency: 4 },
      )
      results.push(...modules)
    }
    const { manifest, id } = yield* dataset.save(
      results.map((result) => result.entry),
    )
    const stats = {
      dataset: id,
      symbols: summarizeSymbols(results),
      modules: entries.length,
      hits: results.filter((result) => result.hit).length,
      written: results.reduce((total, result) => total + result.written, 0),
      elapsedMs: (yield* Clock.currentTimeMillis) - started,
      peakRssKiB: process.resourceUsage().maxRSS,
    }
    yield* Effect.annotateCurrentSpan(stats)
    return { manifest, stats }
  })

  return Compiler.of({ compile })
})

export const layer = Layer.effect(Compiler, make).pipe(
  Layer.provide(Layer.mergeAll(Dataset.layer, Reflection.layer)),
)

/**
 * Compile into a fresh store staged beside `output`, reading the existing
 * output as the previous compilation, so only the verified entries this
 * dataset uses are kept. The output is replaced only after compilation
 * succeeds; on failure it is left as it was.
 */
export const compilePruned = Effect.fn("Compiler.compilePruned")(function* (
  data: string,
  output: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const staging = yield* Artifacts.stageBeside(output, Artifacts.storeEntries)
  const previous = (yield* fs.exists(output))
    ? yield* Artifacts.makeLocal(output)
    : undefined
  const next = path.join(staging, "store")
  yield* fs.makeDirectory(next)
  const result = yield* Compiler.use((compiler) =>
    compiler.compile({ data, previous }),
  ).pipe(Effect.provide(layer.pipe(Layer.provide(Artifacts.layerLocal(next)))))
  yield* Artifacts.swapDirectory(next, output, Artifacts.storeEntries)
  return result
}, Effect.scoped)
