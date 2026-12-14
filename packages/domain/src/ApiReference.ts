import * as ReleaseVersion from "./ReleaseVersion.ts"
import type { JSONOutput } from "typedoc"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

import { GitRevision } from "./ApiReferenceSnapshot.ts"

export const EffectRepository = "Effect-TS/effect"
export const Release = Schema.String.check(
  Schema.isPattern(ReleaseVersion.pattern),
)
export const Version = Schema.String.check(Schema.isPattern(/^v\d+$/))
export const PackageSlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/),
  Schema.makeFilter(
    (value) => value !== "releases" && value !== "releases.json",
  ),
)
export const ModulePath = Schema.NonEmptyString.check(
  Schema.makeFilter((value) =>
    value
      .split("/")
      .every(
        (part) =>
          part !== "" && part !== "." && part !== ".." && !/[\\?#%]/.test(part),
      ),
  ),
)
export const RepositoryPath = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (path) =>
      !path.includes("\\") &&
      !path.includes(":") &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
    { expected: "a relative repository path" },
  ),
)
/** Snapshot manifests use slash-separated paths relative to their containing directory. */
export const SnapshotPath = RepositoryPath.check(
  Schema.makeFilter((path) => !path.includes("\0"), {
    expected: "a portable snapshot path",
  }),
)
export const packageSlug = (name: string) => name.replace(/^@effect\//, "")
export const modulePath = (value: string) =>
  value === "." ? "index" : value.slice(2)
export const moduleId = (channel: string, slug: string, path: string) =>
  [channel, slug, path].join("/")

const isModulePath = Schema.is(ModulePath)
const isPackageSlug = Schema.is(PackageSlug)
export const ModuleExport = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      value === "." ||
      (value.startsWith("./") && isModulePath(modulePath(value))),
    { expected: "a root or relative package export" },
  ),
)
const PackageName = Schema.NonEmptyString.check(
  Schema.makeFilter((name) => isPackageSlug(packageSlug(name)), {
    expected: "a package name with a valid API slug",
  }),
)

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const UrlString = Schema.String.check(
  Schema.makeFilter((value: string) => URL.canParse(value), {
    expected: "a URL",
  }),
)

export const ApiReferenceEntry = Schema.Struct({
  version: Version,
  revision: GitRevision,
  packageName: Schema.NonEmptyString,
  packageSlug: PackageSlug,
  packageVersion: Schema.NonEmptyString,
  packageDescription: Schema.NonEmptyString,
  packageModuleCount: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
  ),
  packageNpmUrl: UrlString,
  packageSourceUrl: UrlString,
  modulePath: ModulePath,
  barrelPath: Schema.optional(Schema.NonEmptyString),
  exportPath: Schema.NonEmptyString,
  sourcePath: Schema.NonEmptyString,
  reflectionPath: Schema.NonEmptyString,
  reflectionDigest: Digest,
  typedocSchemaVersion: Schema.Literal("2.0"),
})

export type ApiReferenceEntry = typeof ApiReferenceEntry.Type

export const TypeDocProjectReflection =
  Schema.declare<JSONOutput.ProjectReflection>(
    (value): value is JSONOutput.ProjectReflection =>
      typeof value === "object" &&
      value !== null &&
      "schemaVersion" in value &&
      value.schemaVersion === "2.0" &&
      "variant" in value &&
      value.variant === "project" &&
      "id" in value &&
      typeof value.id === "number" &&
      "name" in value &&
      typeof value.name === "string" &&
      "kind" in value &&
      typeof value.kind === "number" &&
      "flags" in value &&
      typeof value.flags === "object" &&
      value.flags !== null,
    { expected: "a TypeDoc project reflection" },
  )

export type TypeDocProjectReflection = JSONOutput.ProjectReflection

export const ApiReferenceDatasetManifest = Schema.Struct({
  datasetSchemaVersion: Schema.Literal(1),
  // Older snapshots only identify the release in the core package entry.
  release: Schema.optional(Release),
  repository: Schema.optional(Schema.Literal(EffectRepository)),
  channel: Version,
  typedocVersion: Schema.NonEmptyString,
  typedocSchemaVersion: Schema.Literal("2.0"),
  revision: GitRevision,
  packages: Schema.Array(
    Schema.Struct({
      name: PackageName,
      version: Schema.NonEmptyString,
      manifest: SnapshotPath,
    }),
  ),
}).check(
  Schema.makeFilter((dataset) => {
    const slugs = new Map<string, string>()
    for (const { name } of dataset.packages) {
      const slug = packageSlug(name)
      const existing = slugs.get(slug)
      if (existing !== undefined) {
        return `Duplicate package slug ${slug} for ${existing} and ${name}`
      }
      slugs.set(slug, name)
    }
    const version = dataset.packages.find(
      (pkg) => pkg.name === "effect",
    )?.version
    if (dataset.release !== undefined && dataset.release !== version) {
      return "Release does not match the effect package"
    }
    if (
      version !== undefined &&
      !ReleaseVersion.belongsTo(dataset.channel, version)
    ) {
      return "Effect version does not match the channel"
    }
    return true
  }),
)

export type ApiReferenceDatasetManifest =
  typeof ApiReferenceDatasetManifest.Type

export const FingerprintPrefix = "v1-"
const Fingerprint = Schema.String.check(
  Schema.isPattern(new RegExp("^" + FingerprintPrefix + "[a-f0-9]{64}$")),
)

export const ApiReferencePackageManifest = Schema.Struct({
  schemaVersion: Schema.Literal(3),
  channel: Version,
  name: PackageName,
  version: Schema.NonEmptyString,
  revision: GitRevision,
  description: Schema.NonEmptyString,
  npmUrl: UrlString,
  sourceUrl: UrlString,
  sourceDirectory: Schema.optional(RepositoryPath),
  barrels: Schema.Array(
    Schema.Struct({
      export: ModuleExport,
      source: Schema.NonEmptyString,
    }),
  ),
  modules: Schema.Array(
    Schema.Struct({
      export: ModuleExport,
      source: Schema.NonEmptyString,
      json: SnapshotPath,
      sha256: Digest,
      // Unknown projection versions fall back to the raw checksum.
      fingerprint: Schema.optionalKey(Fingerprint).pipe(
        Schema.catchDecoding(() => Effect.succeedNone),
      ),
      barrel: Schema.optional(ModuleExport),
    }),
  ),
}).check(
  Schema.makeFilter(({ barrels, modules }) => {
    const exports = new Set<string>()
    const paths = new Map<string, string>()
    for (const entry of [...barrels, ...modules]) {
      const path = modulePath(entry.export)
      const existing = paths.get(path)
      if (existing !== undefined) {
        return `Duplicate module path ${path} for ${existing} and ${entry.export}`
      }
      paths.set(path, entry.export)
    }
    for (const barrel of barrels) {
      exports.add(barrel.export)
    }
    for (const entry of modules) {
      if (entry.barrel !== undefined && !exports.has(entry.barrel)) {
        return `Unknown barrel ${entry.barrel} for ${entry.export}`
      }
    }
    return true
  }),
)

export type ApiReferencePackageManifest =
  typeof ApiReferencePackageManifest.Type
