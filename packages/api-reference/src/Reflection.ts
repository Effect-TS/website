import * as Domain from "@website/domain/ApiReference"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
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
      requiredChannels?: ReadonlyArray<string>,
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

type ReadError = PlatformError.PlatformError | ReflectionError

export interface Entry {
  readonly fingerprint?: string | undefined
  readonly data: Domain.ApiReferenceEntry
  readonly id: string
  readonly packageSource: SourceLocation.PackageSource
  readonly reflectionPath: string
}

const Reason = Schema.Union([
  Schema.TaggedStruct("MissingDataset", {}),
  Schema.TaggedStruct("EmptyDataset", {}),
  Schema.TaggedStruct("MissingChannel", { channel: Schema.String }),
  Schema.TaggedStruct("InvalidManifest", {
    detail: Schema.String,
    cause: Schema.Defect(),
  }),
  Schema.TaggedStruct("ManifestMismatch", {
    field: Schema.String,
    expected: Schema.String,
    actual: Schema.String,
  }),
  Schema.TaggedStruct("InvalidReflection", {
    module: Schema.String,
    detail: Schema.String,
    cause: Schema.Defect(),
  }),
])

export class ReflectionError extends Schema.TaggedError<
  ReflectionError,
  { readonly brand: unique symbol }
>()("ReflectionError", { path: Schema.String, reason: Reason }) {
  override get message() {
    const { path, reason } = this
    switch (reason._tag) {
      case "MissingDataset":
        return `Missing API dataset at ${path}`
      case "EmptyDataset":
        return `No API modules found in ${path}`
      case "MissingChannel":
        return `Missing channel ${reason.channel} in ${path}`
      case "InvalidManifest":
        return `Invalid manifest ${path}: ${reason.detail}`
      case "ManifestMismatch":
        return `Manifest ${path} declares ${reason.field} ${reason.actual}, expected ${reason.expected}`
      case "InvalidReflection":
        return `Invalid reflection for ${reason.module} in ${path}: ${reason.detail}`
    }
  }
}

const invalidManifest = (path: string) => (cause: Schema.SchemaError) =>
  new ReflectionError({
    path,
    reason: { _tag: "InvalidManifest", detail: cause.message, cause },
  })

const mismatch = (
  path: string,
  field: string,
  expected: string,
  actual: string,
) =>
  new ReflectionError({
    path,
    reason: { _tag: "ManifestMismatch", field, expected, actual },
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
            reason: { _tag: "MissingDataset" },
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
          reason: { _tag: "MissingChannel", channel },
        })
      }
    }
    if (versions.length === 0) {
      return yield* new ReflectionError({
        path: baseDirectory,
        reason: { _tag: "EmptyDataset" },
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
        reason: { _tag: "EmptyDataset" },
      })
    }
    return entries
  })

  const loadEntries = Effect.fn("Reflection.loadEntries")(function* (
    baseDirectory: string,
    requiredChannels: ReadonlyArray<string> = [],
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
            reason: {
              _tag: "InvalidReflection",
              module: id,
              detail: cause.message,
              cause,
            },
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

type ResolverEntry = Pick<
  Domain.ApiReferenceEntry,
  "modulePath" | "packageName" | "packageSlug" | "sourcePath" | "version"
>

export type SymbolResolution =
  | { readonly _tag: "Resolved"; readonly href: string }
  | { readonly _tag: "External" }
  | { readonly _tag: "InvalidPath" }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Ambiguous" }

/** Resolves a symbol to a module page only when one source matches within the channel. */
export function createSymbolResolver(
  entries: ReadonlyArray<ResolverEntry>,
): (target: SymbolTarget) => SymbolResolution {
  const packages = new Set(entries.map((entry) => entry.packageName))
  const entriesByTarget = Map.groupBy(entries, (entry) =>
    symbolKey(entry.packageName, normalizeSourcePath(entry.sourcePath)),
  )

  return (target) => {
    // A partial snapshot may deliberately omit a package.
    if (!packages.has(target.packageName)) {
      return { _tag: "External" }
    }
    const sourcePath = normalizeSourcePath(target.packagePath)
    if (sourcePath === undefined) {
      return { _tag: "InvalidPath" }
    }
    const matches = entriesByTarget.get(
      symbolKey(target.packageName, sourcePath),
    )
    if (!matches) {
      return { _tag: "Missing" }
    }
    if (matches.length !== 1) {
      return { _tag: "Ambiguous" }
    }
    const [entry] = matches
    return {
      _tag: "Resolved",
      href: Release.moduleHref(
        entry.version,
        entry.packageSlug,
        entry.modulePath,
      ),
    }
  }
}

function symbolKey(
  packageName: string,
  sourcePath: string | undefined,
): string {
  return JSON.stringify([packageName, sourcePath])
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
