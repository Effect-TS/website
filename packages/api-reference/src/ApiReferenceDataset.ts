import { PackageSource, packageSource } from "./SourceLocation.ts"
import type { ApiReferenceEntry } from "@website/domain/ApiReference"
import {
  ApiReferenceDatasetManifest,
  ModulePath,
  PackageSlug,
  ApiReferencePackageManifest,
} from "@website/domain/ApiReference"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"

export class InvalidDataset extends Schema.TaggedError<
  InvalidDataset,
  { readonly brand: unique symbol }
>()("InvalidDataset", { message: Schema.String }) {}
const decodeDataset = Schema.decodeEffect(
  Schema.fromJsonString(ApiReferenceDatasetManifest),
)
const decodePackage = Schema.decodeEffect(
  Schema.fromJsonString(ApiReferencePackageManifest),
)
const exportPathToModulePath = (value: string) =>
  Schema.decodeEffect(ModulePath)(
    value === "." ? "index" : value.replace(/^\.\//, ""),
  )

const safeResolve = Effect.fnUntraced(function* (base: string, file: string) {
  const path = yield* Path.Path
  const resolved = path.resolve(base, file)
  const relative = path.relative(base, resolved)
  if (relative.startsWith("..") || path.isAbsolute(relative))
    return yield* new InvalidDataset({
      message: "Path escapes dataset: " + file,
    })
  return resolved
})

export interface ApiReferenceDatasetEntry {
  readonly fingerprint?: string | undefined
  readonly data: ApiReferenceEntry
  readonly id: string
  readonly packageSource: PackageSource
  readonly reflectionPath: string
}

export const loadApiReferenceDataset = Effect.fn(
  "ApiReference.loadApiReferenceDataset",
)(function* (baseDirectory: string) {
  const fs = yield* FileSystem.FileSystem
  const { join, relative, dirname } = yield* Path.Path
  const directories = yield* fs
    .readDirectoryEntries(baseDirectory)
    .pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
    )
  const versions = directories
    .filter((entry) => entry.type === "Directory" && /^v\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  const entries: Array<ApiReferenceDatasetEntry> = []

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

    const packageSlugs = new Map<string, string>()
    for (const packageEntry of dataset.packages) {
      const packageManifestPath = yield* safeResolve(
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
      const packageSlug = yield* Schema.decodeEffect(PackageSlug)(
        packageManifest.name.replace(/^@effect\//, ""),
      )
      const existingPackage = packageSlugs.get(packageSlug)
      if (existingPackage !== undefined) {
        return yield* new InvalidDataset({
          message: `API package slug ${JSON.stringify(packageSlug)} is shared by ${existingPackage} and ${packageManifest.name}`,
        })
      }
      packageSlugs.set(packageSlug, packageManifest.name)

      const source = yield* Schema.decodeUnknownEffect(PackageSource)(
        packageSource(
          packageManifest.sourceDirectory,
          packageManifest.sourceUrl,
        ),
      )
      const packageDirectory = dirname(packageManifestPath)
      const barrelExports = new Set(
        packageManifest.barrels.map((barrel) => barrel.export),
      )
      for (const module of packageManifest.modules) {
        if (module.barrel !== undefined && !barrelExports.has(module.barrel)) {
          return yield* new InvalidDataset({
            message: `API module ${module.export} references unknown barrel ${module.barrel}: ${packageManifestPath}`,
          })
        }
        const modulePath = yield* exportPathToModulePath(module.export)
        const reflectionPath = yield* safeResolve(packageDirectory, module.json)
        const id = `${version}/${packageSlug}/${modulePath}`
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
                : yield* exportPathToModulePath(module.barrel),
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
