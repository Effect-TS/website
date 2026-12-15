import * as ReleaseVersion from "./ReleaseVersion.ts"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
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

export const ApiReferenceDatasetManifest = Schema.Struct({
  datasetSchemaVersion: Schema.Literal(1),
  repository: Schema.optional(Schema.Literal(EffectRepository)),
  // Older snapshots only identify the release in the core package entry.
  release: Schema.optional(Release),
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
  sourceDirectory: Schema.optional(RepositoryPath),
  sourceUrl: UrlString,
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

/** The current channel has a stable root. Archive roots include the exact release. */
export function apiRoot(channel: string, release?: string) {
  const base = `/docs/${channel}/api`
  return release ? `${base}/releases/${release}` : base
}

/** Store channel-relative links so the same document can be rendered for any release. */
export function moduleHref(channel: string, slug: string, path: string) {
  return [apiRoot(channel), slug, path].join("/")
}

export const RenderId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("RenderId"))
export const Catalog = Schema.Struct({
  releases: Schema.Record(Release, RenderId),
  current: Schema.optional(RenderId),
})
export type Catalog = typeof Catalog.Type

function renderFor(
  catalog: Catalog,
  channel: string,
  parts: ReadonlyArray<string>,
) {
  if (parts[0] !== "releases") {
    return catalog.current
  }
  const release = parts[1]
  if (!ReleaseVersion.belongsTo(channel, release)) {
    return undefined
  }
  return catalog.releases[release]
}

function invalidSegment(part: string) {
  return part === ".." || part === "." || part.includes("\\")
}

/** Resolve the requested selector only. A missing archive must never serve current content. */
export function pageKey(catalog: Catalog, channel: string, path: string) {
  const parts = path.split("/")
  if (parts.some(invalidSegment)) {
    return undefined
  }
  const id = renderFor(catalog, channel, parts)
  if (!id) {
    return undefined
  }
  return `renders/${id}${apiRoot(channel)}${path ? "/" + path : ""}/index.html`
}

export const SourceLocation = Schema.Struct({
  path: RepositoryPath,
  line: Schema.Int.check(Schema.isGreaterThan(0)),
  character: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type SourceLocation = typeof SourceLocation.Type

export type ResolvedSource =
  | { readonly location: SourceLocation; readonly sourceUrl: undefined }
  | { readonly location?: undefined; readonly sourceUrl: string | undefined }

const repository = "https://github.com/" + EffectRepository
const isLocation = Schema.is(SourceLocation)
const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/")
const decodePath = Option.liftThrowable(decodeURIComponent)

function parseSourceUrl(value: string) {
  const url = URL.parse(value)
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    return undefined
  }
  return url
}

const isRepositoryUrl = (url: URL) =>
  url.origin === "https://github.com" &&
  url.pathname
    .toLowerCase()
    .startsWith("/" + EffectRepository.toLowerCase() + "/")

export const ExternalSource = Schema.String.check(
  Schema.makeFilter((value) => parseSourceUrl(value) !== undefined, {
    expected: "an HTTP(S) source URL",
  }),
)

export const PackageSource = Schema.Union([
  Schema.Struct({ directory: RepositoryPath }),
  Schema.Struct({
    url: Schema.String.check(
      Schema.makeFilter(
        (value) => {
          const url = parseSourceUrl(value)
          return url !== undefined && !isRepositoryUrl(url)
        },
        { expected: "an external HTTP(S) package URL" },
      ),
    ),
  }),
])
export type PackageSource = typeof PackageSource.Type

function repositoryPath(url: URL, kind: "tree" | "blob") {
  const match = /^\/[^/]+\/[^/]+\/(tree|blob)\/[a-f0-9]{40}\/(.+)$/.exec(
    url.pathname,
  )
  if (match?.[1] !== kind || !match[2]) {
    return undefined
  }
  return Option.getOrUndefined(decodePath(match[2]))
}

/** Older package manifests only stored a GitHub tree URL. Validate the result with PackageSource. */
export function packageSource(directory: string | undefined, value: string) {
  if (directory !== undefined) {
    return { directory }
  }
  const url = parseSourceUrl(value)
  if (url && isRepositoryUrl(url)) {
    return { directory: repositoryPath(url, "tree") }
  }
  return { url: value }
}

export function packageSourceUrl(revision: GitRevision, source: PackageSource) {
  return "directory" in source
    ? `${repository}/tree/${revision}/${encodePath(source.directory)}`
    : source.url
}

export function sourceUrl(revision: GitRevision, source: SourceLocation) {
  return `${repository}/blob/${revision}/${encodePath(source.path)}#L${source.line}`
}

// Legacy snapshots may provide only a GitHub URL. Keep this boundary independent of TypeDoc.
interface SourceReference {
  readonly url?: string | undefined
  readonly fileName?: string | undefined
  readonly line: number
  readonly character: number
}

function legacyLocation(url: URL) {
  const line = /^#L([0-9]+)$/.exec(url.hash)
  if (!line) {
    return undefined
  }
  const location = {
    path: repositoryPath(url, "blob"),
    line: Number(line[1]),
    character: 0,
  }
  return isLocation(location) ? location : undefined
}

function structuredLocation(ref: SourceReference) {
  const location = {
    path: ref.fileName,
    line: ref.line,
    character: ref.character,
  }
  return isLocation(location) ? location : undefined
}

/** Keep external links intact. Repository links are rebuilt with the selected channel's revision. */
export function firstSource(
  sources: ReadonlyArray<SourceReference> | undefined,
): ResolvedSource {
  for (const ref of sources ?? []) {
    const url = ref.url ? parseSourceUrl(ref.url) : undefined
    if (url && !isRepositoryUrl(url)) {
      return { sourceUrl: url.href }
    }
    const location =
      ref.fileName === undefined && url
        ? legacyLocation(url)
        : structuredLocation(ref)
    if (location) {
      return { location, sourceUrl: undefined }
    }
  }
  return { sourceUrl: undefined }
}
