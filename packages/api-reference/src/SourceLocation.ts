import * as Domain from "@website/domain/ApiReference"
import type * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as TypeDoc from "typedoc"

export const SourceLocation = Schema.Struct({
  path: Domain.RepositoryPath,
  line: Schema.Int.check(Schema.isGreaterThan(0)),
  character: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type SourceLocation = typeof SourceLocation.Type

export type ResolvedSource =
  | { readonly location: SourceLocation; readonly sourceUrl: undefined }
  | { readonly location?: undefined; readonly sourceUrl: string | undefined }

const repository = "https://github.com/" + Domain.EffectRepository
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
    .startsWith("/" + Domain.EffectRepository.toLowerCase() + "/")

export const ExternalSource = Schema.String.check(
  Schema.makeFilter((value) => parseSourceUrl(value) !== undefined, {
    expected: "an HTTP(S) source URL",
  }),
)

export const PackageSource = Schema.Union([
  Schema.Struct({ directory: Domain.RepositoryPath }),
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

export function packageSourceUrl(
  revision: Snapshot.GitRevision,
  source: PackageSource,
) {
  return "directory" in source
    ? `${repository}/tree/${revision}/${encodePath(source.directory)}`
    : source.url
}

export function sourceUrl(
  revision: Snapshot.GitRevision,
  source: SourceLocation,
) {
  return `${repository}/blob/${revision}/${encodePath(source.path)}#L${source.line}`
}

type SourceReference = TypeDoc.JSONOutput.SourceReference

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
