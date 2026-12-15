import type * as Dataset from "@website/api-reference/Dataset"
import * as Domain from "@website/domain/ApiReference"
import * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export const ARCHIVE_FORMAT = 1 as const
export const ARCHIVE_PREFIX = "archive/v1"
// Expanded codecs can contain millions of characters. Keep the complete text
// without creating hundreds of thousands of syntax-highlighting spans.
export const MAX_HIGHLIGHTED_SIGNATURE_LENGTH = 100_000

export const signatureSnippetKey = (anchor: string) => `signature:${anchor}`
export const exampleSnippetKey = (anchor: string, index: number) =>
  `example:${anchor}:${index}`
export const moduleExampleSnippetKey = (index: number) => `module:${index}`

export function readSnippet(
  snippets: Readonly<Record<string, string>> | undefined,
  key: string,
  hasCode: boolean,
  context?: string,
): string | undefined {
  if (snippets !== undefined && Object.hasOwn(snippets, key)) {
    const value = snippets[key]
    if (value !== undefined && value.length > 0) {
      return value
    }
  }
  if (!hasCode) {
    throw new Error(
      context === undefined
        ? `Missing precompiled snippet "${key}"`
        : `Missing precompiled snippet "${key}" for ${context}`,
    )
  }
  return undefined
}

export const HexSha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export type HexSha256 = typeof HexSha256.Type

// Mirror @website/api-reference/Digest brands without importing node:crypto.
const ModuleDigest = HexSha256.pipe(
  Schema.brand("ContentHash"),
  Schema.brand("ModuleDigest"),
)

const text = Schema.optional(Schema.String)

const ExampleSchema = Schema.Struct({
  language: Schema.Literals(["bash", "javascript", "json", "typescript"]),
  ownerName: Schema.String,
  title: text,
  since: text,
  source: Schema.String,
  sourceUrl: Schema.optional(Domain.ExternalSource),
  location: Schema.optional(Domain.SourceLocation),
})

const documentationFields = {
  commentHtml: text,
  commentMarkdown: text,
  examples: Schema.Array(ExampleSchema),
  since: text,
  stability: text,
  sourceUrl: Schema.optional(Domain.ExternalSource),
  location: Schema.optional(Domain.SourceLocation),
}

const DeclarationSchema = Schema.Struct({
  ...documentationFields,
  anchor: Schema.NonEmptyString,
  category: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  signature: text,
  typeKind: text,
})

export const ModuleDocumentSchema = Schema.Struct({
  ...documentationFields,
  declarationCount: Schema.Finite,
  groups: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      slug: Schema.String,
      declarations: Schema.Array(DeclarationSchema),
    }),
  ),
})

export const ModuleEntrySchema = Schema.Struct({
  id: Schema.NonEmptyString,
  digest: ModuleDigest,
  data: Schema.Struct({
    version: Domain.Version,
    revision: Snapshot.GitRevision,
    packageSlug: Domain.PackageSlug,
    packageName: Schema.NonEmptyString,
    packageVersion: Schema.NonEmptyString,
    packageDescription: Schema.String,
    packageNpmUrl: Schema.String,
    packageSourceUrl: Schema.String,
    packageModuleCount: Schema.Finite,
    modulePath: Domain.ModulePath,
  }),
})

export const ReleasePointerSchema = Schema.Struct({
  format: Schema.Literal(ARCHIVE_FORMAT),
  dataset: HexSha256,
})
export type ReleasePointer = typeof ReleasePointerSchema.Type

export const ArchiveDatasetSchema = Schema.Struct({
  format: Schema.Literal(ARCHIVE_FORMAT),
  channel: Domain.Version,
  release: Domain.Release,
  entries: Schema.NonEmptyArray(ModuleEntrySchema),
  objects: Schema.Record(Schema.String, HexSha256),
}).check(
  Schema.makeFilter((dataset) => {
    if (!ReleaseVersion.belongsTo(dataset.channel, dataset.release)) {
      return `Release does not belong to channel ${dataset.channel}`
    }
    const objectKeys = new Set(Object.keys(dataset.objects))
    const seen = new Set<string>()
    for (const entry of dataset.entries) {
      if (entry.data.version !== dataset.channel) {
        return `Entry ${entry.id} version ${entry.data.version} does not match dataset channel ${dataset.channel}`
      }
      const expectedId = Domain.moduleId(
        entry.data.version,
        entry.data.packageSlug,
        entry.data.modulePath,
      )
      if (entry.id !== expectedId) {
        return `Entry id ${entry.id} does not match expected id ${expectedId}`
      }
      if (seen.has(entry.id)) {
        return `Duplicate entry id ${entry.id}`
      }
      seen.add(entry.id)
      if (!objectKeys.has(entry.id)) {
        return `Missing object digest for entry ${entry.id}`
      }
    }
    if (objectKeys.size !== seen.size) {
      return "Dataset objects contain keys not present in entries"
    }
    return true
  }),
)
export type ArchiveDataset = typeof ArchiveDatasetSchema.Type

export const ArchiveObjectSchema = Schema.Struct({
  document: ModuleDocumentSchema,
  snippets: Schema.Record(Schema.String, Schema.String),
})
export type ArchiveObject = typeof ArchiveObjectSchema.Type

export const CachedHtmlSchema = Schema.Struct({
  format: Schema.Literal(ARCHIVE_FORMAT),
  headers: Schema.Array(Schema.Tuple([Schema.NonEmptyString, Schema.String])),
  html: Schema.NonEmptyString,
})
export type CachedHtml = typeof CachedHtmlSchema.Type

const ReleasePointerJson = Schema.fromJsonString(ReleasePointerSchema)
const ArchiveDatasetJson = Schema.fromJsonString(ArchiveDatasetSchema)
const ArchiveObjectJson = Schema.fromJsonString(ArchiveObjectSchema)
const CachedHtmlJson = Schema.fromJsonString(CachedHtmlSchema)

export const decodeReleasePointer = Schema.decodeEffect(ReleasePointerJson)
export const encodeReleasePointer = Schema.encodeEffect(ReleasePointerJson)
export const decodeArchiveDataset = Schema.decodeEffect(ArchiveDatasetJson)
export const encodeArchiveDataset = Schema.encodeEffect(ArchiveDatasetJson)
export const decodeArchiveObject = Schema.decodeEffect(ArchiveObjectJson)
export const encodeArchiveObject = Schema.encodeEffect(ArchiveObjectJson)
export const decodeCachedHtml = Schema.decodeEffect(CachedHtmlJson)
export const encodeCachedHtml = Schema.encodeEffect(CachedHtmlJson)

export interface ArchiveRoute {
  readonly channel: string
  readonly release: string
  readonly packageSlug?: string | undefined
  readonly modulePath?: string | undefined
  readonly canonicalPage: string
}

export type ParsedArchiveRoute =
  | { readonly _tag: "NotArchive" }
  | { readonly _tag: "Invalid" }
  | { readonly _tag: "Valid"; readonly route: ArchiveRoute }

const isVersion = Schema.is(Domain.Version)
const isPackageSlug = Schema.is(Domain.PackageSlug)
const isModulePath = Schema.is(Domain.ModulePath)

function decodeSegment(raw: string): string | undefined {
  if (raw.length === 0) {
    return undefined
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return undefined
  }
  if (
    decoded.length === 0 ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    return undefined
  }
  return decoded
}

/**
 * Parse and validate an archive route pathname.
 * Returns `NotArchive` for non-archive routes, `Invalid` for malformed archive
 * paths (including traversal or channel/release mismatches), and `Valid` for
 * index, package, or module archive routes.
 */
export function parseArchiveRoute(pathname: string): ParsedArchiveRoute {
  const match = /^\/docs\/([^/]+)\/api\/releases(?:\/(.*))?$/.exec(pathname)
  if (!match) {
    return { _tag: "NotArchive" }
  }
  const rawChannel = match[1]
  const rest = match[2]
  if (rawChannel === undefined || rest === undefined || rest.length === 0) {
    return { _tag: "Invalid" }
  }
  const channel = decodeSegment(rawChannel)
  if (channel === undefined || !isVersion(channel)) {
    return { _tag: "Invalid" }
  }
  // Allow at most one trailing slash so canonical and trailing-slash URLs map identically.
  const trimmed = rest.endsWith("/") ? rest.slice(0, -1) : rest
  if (trimmed.length === 0) {
    return { _tag: "Invalid" }
  }
  const rawSegments = trimmed.split("/")
  const segments: Array<string> = []
  for (const raw of rawSegments) {
    const decoded = decodeSegment(raw)
    if (decoded === undefined) {
      return { _tag: "Invalid" }
    }
    segments.push(decoded)
  }

  const [release, packageSlug, ...moduleSegments] = segments
  if (release === undefined || !ReleaseVersion.belongsTo(channel, release)) {
    return { _tag: "Invalid" }
  }
  if (packageSlug === undefined) {
    return {
      _tag: "Valid",
      route: {
        channel,
        release,
        canonicalPage: "index.html",
      },
    }
  }
  if (!isPackageSlug(packageSlug)) {
    return { _tag: "Invalid" }
  }
  if (moduleSegments.length === 0) {
    return {
      _tag: "Valid",
      route: {
        channel,
        release,
        packageSlug,
        canonicalPage: `${packageSlug}/index.html`,
      },
    }
  }
  const modulePath = moduleSegments.join("/")
  if (!isModulePath(modulePath)) {
    return { _tag: "Invalid" }
  }
  return {
    _tag: "Valid",
    route: {
      channel,
      release,
      packageSlug,
      modulePath,
      canonicalPage: `${packageSlug}/${modulePath}/index.html`,
    },
  }
}

export function releasePointerKey(channel: string, release: string): string {
  return `${ARCHIVE_PREFIX}/${channel}/${release}.json`
}

export function datasetKey(dataset: string): string {
  return `${ARCHIVE_PREFIX}/datasets/${dataset}.json`
}

export function objectKey(digest: string): string {
  return `${ARCHIVE_PREFIX}/objects/${digest}.json`
}

export class HashError extends Schema.TaggedError<
  HashError,
  { readonly brand: unique symbol }
>()("HashError", {
  cause: Schema.Defect(),
}) {}

/** Worker-safe SHA-256 hex digest using Web Crypto. */
export const sha256Hex = Effect.fnUntraced(function* (
  input: string | Uint8Array,
) {
  const bytes =
    typeof input === "string"
      ? new TextEncoder().encode(input)
      : new Uint8Array(input)
  const digest = yield* Effect.tryPromise({
    try: () => globalThis.crypto.subtle.digest("SHA-256", bytes),
    catch: (cause) => new HashError({ cause }),
  })
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
})

const safeRevisionSegment = /^[A-Za-z0-9._-]{1,128}$/

/** Build a collision-free R2 HTML cache key scoped by website revision, dataset, release, and canonical page. */
export const renderedHtmlKey = Effect.fnUntraced(function* (
  websiteRevision: string,
  dataset: string,
  route: ArchiveRoute,
) {
  const revisionSegment =
    safeRevisionSegment.test(websiteRevision) &&
    websiteRevision !== "." &&
    websiteRevision !== ".." &&
    !websiteRevision.startsWith("h-")
      ? websiteRevision
      : `h-${yield* sha256Hex(websiteRevision)}`
  return `${ARCHIVE_PREFIX}/rendered/${revisionSegment}/${dataset}/${route.channel}/${route.release}/${route.canonicalPage}.json`
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Resolve source locations and rewrite channel-relative internal links to the
 * exact archive release root. Idempotent if links are already release-scoped.
 * Never alters signatures, code examples, or pre-highlighted snippets.
 */
export function resolveArchiveDocument(
  document: Dataset.ModuleDocument,
  entry: Dataset.ModuleEntry,
  channel: string,
  release: string,
): Dataset.ModuleDocument {
  const base = Domain.apiRoot(channel)
  const root = Domain.apiRoot(channel, release)
  const linkPattern = new RegExp(
    `href="${escapeRegExp(base)}/(?!releases/)`,
    "g",
  )
  const rewriteHtml = (html: string) =>
    html.replace(linkPattern, `href="${root}/`)
  const revision = entry.data.revision
  const source = ({
    location,
  }: {
    readonly location?: Domain.SourceLocation | undefined
  }) => (location ? { sourceUrl: Domain.sourceUrl(revision, location) } : {})
  const mapDoc = (
    value: Pick<
      Dataset.ModuleDocument,
      "examples" | "commentHtml" | "location"
    >,
  ) => ({
    ...source(value),
    commentHtml:
      value.commentHtml === undefined
        ? undefined
        : rewriteHtml(value.commentHtml),
    examples: value.examples.map((example) => ({
      ...example,
      ...source(example),
    })),
  })
  return {
    ...document,
    ...mapDoc(document),
    groups: document.groups.map((group) => ({
      ...group,
      declarations: group.declarations.map((declaration) => ({
        ...declaration,
        ...mapDoc(declaration),
      })),
    })),
  }
}
