import type { JSONOutput } from "typedoc"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

import { GitRevision } from "./ApiReferenceSnapshot.ts"

export const EffectRepository = "Effect-TS/effect"
export const Release = Schema.String.check(
  Schema.isPattern(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  ),
)
export const channelOf = (release: string) => "v" + release.split(".")[0]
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
      name: Schema.NonEmptyString,
      version: Schema.NonEmptyString,
      manifest: Schema.NonEmptyString,
    }),
  ),
}).check(
  Schema.makeFilter((dataset) => {
    if (
      new Set(dataset.packages.map((pkg) => pkg.name)).size !==
      dataset.packages.length
    )
      return "Duplicate package name"
    const version = dataset.packages.find(
      (pkg) => pkg.name === "effect",
    )?.version
    if (dataset.release !== undefined && dataset.release !== version)
      return "Release does not match the effect package"
    if (
      version !== undefined &&
      (!Schema.is(Release)(version) || channelOf(version) !== dataset.channel)
    )
      return "Effect version does not match the channel"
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
  name: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  revision: GitRevision,
  description: Schema.NonEmptyString,
  npmUrl: UrlString,
  sourceUrl: UrlString,
  sourceDirectory: Schema.optional(RepositoryPath),
  barrels: Schema.Array(
    Schema.Struct({
      export: Schema.NonEmptyString,
      source: Schema.NonEmptyString,
    }),
  ),
  modules: Schema.Array(
    Schema.Struct({
      export: Schema.NonEmptyString,
      source: Schema.NonEmptyString,
      json: Schema.NonEmptyString,
      sha256: Digest,
      // Unknown projection versions fall back to the raw checksum.
      fingerprint: Schema.optionalKey(Fingerprint).pipe(
        Schema.catchDecoding(() => Effect.succeedNone),
      ),
      barrel: Schema.optional(Schema.NonEmptyString),
    }),
  ),
})

export type ApiReferencePackageManifest =
  typeof ApiReferencePackageManifest.Type
