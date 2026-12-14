import * as Domain from "@website/domain/ApiReference"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Fn from "effect/Function"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"
import * as Schema from "effect/Schema"
import * as Digest from "./Digest.ts"
import * as Release from "./Release.ts"
import * as SourceLocation from "./SourceLocation.ts"
import * as TypeDoc from "./TypeDoc.ts"

export class Reflection extends Context.Service<
  Reflection,
  {
    /**
     * Reads the channel and package manifests under the snapshot directory.
     * Validates module paths and metadata without opening reflection files.
     * Fails if the snapshot is missing, a channel is empty, or a channel
     * listed in `requiredChannels` is absent. Local builds can omit the list.
     */
    readonly loadEntries: (
      baseDirectory: string,
      requiredChannels?: RequiredChannels,
    ) => Effect.Effect<ReadonlyArray<Entry>, ReadError>

    /**
     * Reads one TypeDoc project on demand. Checks the file's SHA-256 digest
     * against its manifest entry before decoding the project.
     */
    readonly loadReflection: (
      entry: Entry,
    ) => Effect.Effect<
      TypeDoc.ProjectReflection,
      Digest.IntegrityError | ReadError
    >
  }
>()("@website/api-reference/Reflection") {}

type RequiredChannels = ReadonlyArray<string> | undefined
type ReadError = PlatformError.PlatformError | ReflectionError

export interface Entry {
  readonly fingerprint?: string | undefined
  readonly data: Domain.ApiReferenceEntry
  readonly id: string
  readonly packageSource: SourceLocation.PackageSource
  readonly reflectionPath: string
}

const Reason = Schema.TaggedUnion({
  MissingDataset: {},
  EmptyDataset: {},
  MissingChannel: { channel: Schema.String },
  InvalidManifest: {
    detail: Schema.String,
    cause: Schema.Defect(),
  },
  ManifestMismatch: {
    field: Schema.String,
    expected: Schema.String,
    actual: Schema.String,
  },
  InvalidReflection: {
    module: Schema.String,
    detail: Schema.String,
    cause: Schema.Defect(),
  },
})

const formatMessage = ({ path, reason }: ReflectionError) =>
  Match.value(reason).pipe(
    Match.tagsExhaustive({
      MissingDataset: () => `Missing API dataset at ${path}`,
      EmptyDataset: () => `No API modules found in ${path}`,
      MissingChannel: ({ channel }) => `Missing channel ${channel} in ${path}`,
      InvalidManifest: ({ detail }) => `Invalid manifest ${path}: ${detail}`,
      ManifestMismatch: ({ field, actual, expected }) =>
        `Manifest ${path} declares ${field} ${actual}, expected ${expected}`,
      InvalidReflection: ({ module, detail }) =>
        `Invalid reflection for ${module} in ${path}: ${detail}`,
    }),
  )

export class ReflectionError extends Schema.TaggedError<
  ReflectionError,
  { readonly brand: unique symbol }
>()("ReflectionError", { path: Schema.String, reason: Reason }) {
  override get message() {
    return formatMessage(this)
  }
}

const invalidManifest = (path: string) => (cause: Schema.SchemaError) =>
  new ReflectionError({
    path,
    reason: Reason.cases.InvalidManifest.make({ detail: cause.message, cause }),
  })

const mismatch = (
  path: string,
  field: string,
  expected: string,
  actual: string,
) =>
  new ReflectionError({
    path,
    reason: Reason.cases.ManifestMismatch.make({ field, expected, actual }),
  })

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const decodeDataset = Schema.decodeEffect(
    Schema.fromJsonString(Domain.ApiReferenceDatasetManifest),
  )
  const decodePackage = Schema.decodeEffect(
    Schema.fromJsonString(Domain.ApiReferencePackageManifest),
  )
  const decodePackageSource = Schema.decodeUnknownEffect(
    SourceLocation.PackageSource,
  )

  const isChannel = Schema.is(Domain.Version)
  const decodeReflection = Schema.decodeEffect(
    Schema.fromJsonString(TypeDoc.ProjectReflection),
  )

  const discoverChannels = Effect.fnUntraced(function* (
    baseDirectory: string,
    requiredChannels: ReadonlyArray<string>,
  ) {
    const directories = yield* fs.readDirectoryEntries(baseDirectory).pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.fail(
          new ReflectionError({
            path: baseDirectory,
            reason: Reason.cases.MissingDataset.make({}),
          }),
        ),
      ),
    )
    const versions = directories
      .filter((entry) => entry.type === "Directory" && isChannel(entry.name))
      .map((entry) => entry.name)
      .sort()
    for (const channel of requiredChannels) {
      if (!versions.includes(channel)) {
        return yield* new ReflectionError({
          path: baseDirectory,
          reason: Reason.cases.MissingChannel.make({ channel }),
        })
      }
    }
    if (versions.length === 0) {
      return yield* new ReflectionError({
        path: baseDirectory,
        reason: Reason.cases.EmptyDataset.make({}),
      })
    }

    return versions
  })

  const readManifest = Effect.fnUntraced(function* <A>(
    file: string,
    decode: (source: string) => Effect.Effect<A, Schema.SchemaError>,
  ) {
    const source = yield* fs.readFileString(file)
    return yield* decode(source).pipe(Effect.mapError(invalidManifest(file)))
  })

  const packageEntries = (
    baseDirectory: string,
    packageManifestPath: string,
    dataset: Domain.ApiReferenceDatasetManifest,
    packageManifest: Domain.ApiReferencePackageManifest,
    source: SourceLocation.PackageSource,
  ) => {
    const packageSlug = Domain.packageSlug(packageManifest.name)
    const packageDirectory = path.dirname(packageManifestPath)
    const makeEntry = (
      module: Domain.ApiReferencePackageManifest["modules"][number],
    ): Entry => {
      const modulePath = Domain.modulePath(module.export)
      const reflectionPath = path.resolve(packageDirectory, module.json)
      const id = Domain.moduleId(dataset.channel, packageSlug, modulePath)
      return {
        fingerprint: module.fingerprint,
        id,
        packageSource: source,
        reflectionPath,
        data: {
          version: dataset.channel,
          revision: dataset.revision,
          packageName: packageManifest.name,
          packageSlug,
          packageVersion: packageManifest.version,
          packageDescription: packageManifest.description,
          packageModuleCount: packageManifest.modules.length,
          packageNpmUrl: packageManifest.npmUrl,
          packageSourceUrl: packageManifest.sourceUrl,
          modulePath,
          barrelPath:
            module.barrel === undefined
              ? undefined
              : Domain.modulePath(module.barrel),
          exportPath: module.export,
          sourcePath: module.source,
          reflectionPath: path.relative(baseDirectory, reflectionPath),
          reflectionDigest: module.sha256,
          typedocSchemaVersion: dataset.typedocSchemaVersion,
        },
      }
    }
    return packageManifest.modules.map(makeEntry)
  }

  const loadPackage = Effect.fnUntraced(function* (
    baseDirectory: string,
    dataset: Domain.ApiReferenceDatasetManifest,
    packageEntry: Domain.ApiReferenceDatasetManifest["packages"][number],
  ) {
    const packageManifestPath = path.join(
      baseDirectory,
      dataset.channel,
      packageEntry.manifest,
    )
    const packageManifest = yield* readManifest(
      packageManifestPath,
      decodePackage,
    )
    const expected = {
      channel: dataset.channel,
      revision: dataset.revision,
      name: packageEntry.name,
      version: packageEntry.version,
    }
    for (const field of ["channel", "revision", "name", "version"] as const) {
      if (packageManifest[field] !== expected[field]) {
        return yield* mismatch(
          packageManifestPath,
          field,
          expected[field],
          packageManifest[field],
        )
      }
    }
    const source = yield* decodePackageSource(
      SourceLocation.packageSource(
        packageManifest.sourceDirectory,
        packageManifest.sourceUrl,
      ),
    ).pipe(Effect.mapError(invalidManifest(packageManifestPath)))

    return packageEntries(
      baseDirectory,
      packageManifestPath,
      dataset,
      packageManifest,
      source,
    )
  })

  const loadChannel = Effect.fnUntraced(function* (
    baseDirectory: string,
    version: string,
  ) {
    const versionDirectory = path.join(baseDirectory, version)
    const file = path.join(versionDirectory, "manifest.json")
    const dataset = yield* readManifest(file, decodeDataset)
    if (dataset.channel !== version) {
      return yield* mismatch(file, "channel", version, dataset.channel)
    }
    // Keep channel processing sequential and preserve manifest order across parallel reads.
    const packages = yield* Effect.forEach(
      dataset.packages,
      (entry) => loadPackage(baseDirectory, dataset, entry),
      { concurrency: 8 },
    )
    const entries = packages.flat()
    if (entries.length === 0) {
      return yield* new ReflectionError({
        path: versionDirectory,
        reason: Reason.cases.EmptyDataset.make({}),
      })
    }
    return entries
  })

  const loadEntries = Effect.fn("Reflection.loadEntries")(function* (
    baseDirectory: string,
    requiredChannels: RequiredChannels = [],
  ) {
    const channels = yield* discoverChannels(baseDirectory, requiredChannels)
    const entries = yield* Effect.forEach(channels, (channel) =>
      loadChannel(baseDirectory, channel),
    )
    return entries.flat()
  })

  const loadReflection = Effect.fn("Reflection.loadReflection")(function* ({
    reflectionPath,
    data,
    id,
  }: Entry) {
    const bytes = yield* fs.readFile(reflectionPath)
    yield* Digest.verify(id, bytes, data.reflectionDigest)
    return yield* decodeReflection(new TextDecoder().decode(bytes)).pipe(
      Effect.mapError(
        (cause) =>
          new ReflectionError({
            path: reflectionPath,
            reason: Reason.cases.InvalidReflection.make({
              module: id,
              detail: cause.message,
              cause,
            }),
          }),
      ),
    )
  })

  return Reflection.of({ loadEntries, loadReflection })
})

export const layer = Layer.effect(Reflection, make)

export interface SymbolTarget {
  readonly packageName: string
  readonly packagePath: string
  readonly qualifiedName: string
}

export interface ResolverEntry {
  readonly id: string
  readonly data: Pick<
    Domain.ApiReferenceEntry,
    "modulePath" | "packageName" | "packageSlug" | "sourcePath"
  >
}

export const SymbolResolution = Schema.TaggedUnion({
  Resolved: { href: Schema.String },
  External: {},
  InvalidPath: {},
  Missing: {},
  Ambiguous: {},
})
export type SymbolResolution = typeof SymbolResolution.Type

export interface LinkResolver {
  /** Returns a module URL only if the requested path exists in this package. */
  readonly resolveModule: (
    packageSlug: string,
    modulePath: string,
  ) => string | undefined

  /** Resolves a TypeDoc symbol only when one source matches in its package. */
  readonly resolveSymbol: (target: SymbolTarget) => SymbolResolution
}

/** Build once per channel and share between cache replay and conversion. */
export function createLinkResolver(
  channel: string,
  entries: ReadonlyArray<ResolverEntry>,
): LinkResolver {
  const ids = new Set(entries.map((entry) => entry.id))
  const packages = Map.groupBy(entries, (entry) => entry.data.packageName)

  // Each group has a stable identity. Only packages targeted by symbols need a source index.
  const indexSources = Fn.memoize((group: ReadonlyArray<ResolverEntry>) =>
    Map.groupBy(group, (entry) => normalizeSourcePath(entry.data.sourcePath)),
  )

  const resolveModule = (packageSlug: string, modulePath: string) =>
    ids.has(Domain.moduleId(channel, packageSlug, modulePath))
      ? Release.moduleHref(channel, packageSlug, modulePath)
      : undefined

  const resolveSymbol = (target: SymbolTarget): SymbolResolution => {
    // A partial snapshot may deliberately omit a package.
    const group = packages.get(target.packageName)
    if (!group) {
      return SymbolResolution.cases.External.make({})
    }
    const sourcePath = normalizeSourcePath(target.packagePath)
    if (sourcePath === undefined) {
      return SymbolResolution.cases.InvalidPath.make({})
    }
    const matches = indexSources(group).get(sourcePath)
    if (!matches) {
      return SymbolResolution.cases.Missing.make({})
    }
    if (matches.length !== 1) {
      return SymbolResolution.cases.Ambiguous.make({})
    }
    const [{ data }] = matches
    return SymbolResolution.cases.Resolved.make({
      href: Release.moduleHref(channel, data.packageSlug, data.modulePath),
    })
  }

  return { resolveModule, resolveSymbol }
}

function normalizeSourcePath(value: string): string | undefined {
  const normalized = value
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/")
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === "." || part === "..")
  ) {
    return undefined
  }
  return normalized
}
