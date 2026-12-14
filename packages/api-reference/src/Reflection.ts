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

export class Reflection extends Context.Service<
  Reflection,
  {
    /**
     * Reads the channel and package manifests under the snapshot directory.
     * Validates module paths and metadata without opening reflection files.
     * A missing directory returns an empty list.
     */
    readonly loadEntries: (
      baseDirectory: string,
    ) => Effect.Effect<ReadonlyArray<Entry>, InvalidDataset | ReadError>

    /**
     * Reads one TypeDoc project on demand. Checks the file's SHA-256 digest
     * against its manifest entry before decoding the project.
     */
    readonly loadReflection: (
      entry: Entry,
    ) => Effect.Effect<
      Domain.TypeDocProjectReflection,
      Digest.IntegrityError | ReadError
    >
  }
>()("@website/api-reference/Reflection") {}

type ReadError = PlatformError.PlatformError | Schema.SchemaError

export interface Entry {
  readonly fingerprint?: string | undefined
  readonly data: Domain.ApiReferenceEntry
  readonly id: string
  readonly packageSource: SourceLocation.PackageSource
  readonly reflectionPath: string
}

export class InvalidDataset extends Schema.TaggedError<
  InvalidDataset,
  { readonly brand: unique symbol }
>()("InvalidDataset", { message: Schema.String }) {}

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

  const loadEntries = Effect.fn("Reflection.loadEntries")(function* (
    baseDirectory: string,
  ) {
    const { join, relative, dirname } = path
    const directories = yield* fs
      .readDirectoryEntries(baseDirectory)
      .pipe(
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.succeed([]),
        ),
      )
    const versions = directories
      .filter(
        (entry) => entry.type === "Directory" && /^v\d+$/.test(entry.name),
      )
      .map((entry) => entry.name)
      .sort()
    const entries: Array<Entry> = []

    for (const version of versions) {
      const versionDirectory = join(baseDirectory, version)
      const datasetManifestPath = join(versionDirectory, "manifest.json")
      const dataset = yield* decodeDataset(
        yield* fs.readFileString(datasetManifestPath),
      )
      if (dataset.channel !== version) {
        return yield* new InvalidDataset({
          message: `API reference dataset channel mismatch: ${datasetManifestPath} declares ${dataset.channel}`,
        })
      }

      for (const packageEntry of dataset.packages) {
        const packageManifestPath = join(
          versionDirectory,
          packageEntry.manifest,
        )
        const packageManifest = yield* decodePackage(
          yield* fs.readFileString(packageManifestPath),
        )
        if (
          packageManifest.channel !== version ||
          packageManifest.revision !== dataset.revision ||
          packageManifest.name !== packageEntry.name ||
          packageManifest.version !== packageEntry.version
        ) {
          return yield* new InvalidDataset({
            message: `API package manifest does not match its dataset entry: ${packageManifestPath}`,
          })
        }
        const packageSlug = Domain.packageSlug(packageManifest.name)
        const source = yield* decodePackageSource(
          SourceLocation.packageSource(
            packageManifest.sourceDirectory,
            packageManifest.sourceUrl,
          ),
        )
        const packageDirectory = dirname(packageManifestPath)
        for (const module of packageManifest.modules) {
          const modulePath = Domain.modulePath(module.export)
          const reflectionPath = path.resolve(packageDirectory, module.json)
          const id = Domain.moduleId(version, packageSlug, modulePath)
          entries.push({
            fingerprint: module.fingerprint,
            id,
            packageSource: source,
            reflectionPath,
            data: {
              version,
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
              reflectionPath: relative(baseDirectory, reflectionPath),
              reflectionDigest: module.sha256,
              typedocSchemaVersion: dataset.typedocSchemaVersion,
            },
          })
        }
      }
    }

    return entries
  })

  const decodeReflection = Schema.decodeEffect(
    Schema.fromJsonString(Domain.TypeDocProjectReflection),
  )

  const loadReflection = Effect.fn("Reflection.loadReflection")(function* ({
    reflectionPath,
    data,
    id,
  }: Entry) {
    const bytes = yield* fs.readFile(reflectionPath)
    yield* Digest.verify(id, bytes, data.reflectionDigest)
    return yield* decodeReflection(new TextDecoder().decode(bytes))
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

/** Resolves a symbol to a module page only when one source matches within the channel. */
export function createSymbolResolver(
  entries: ReadonlyArray<ResolverEntry>,
): (target: SymbolTarget) => string | undefined {
  const entriesByTarget = Map.groupBy(entries, (entry) =>
    symbolKey(entry.packageName, normalizeSourcePath(entry.sourcePath)),
  )

  return (target) => {
    const sourcePath = normalizeSourcePath(target.packagePath)
    if (sourcePath === undefined) {
      return undefined
    }
    const matches = entriesByTarget.get(
      symbolKey(target.packageName, sourcePath),
    )
    const entry = matches?.length === 1 ? matches[0] : undefined
    return entry === undefined
      ? undefined
      : Release.moduleHref(entry.version, entry.packageSlug, entry.modulePath)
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
