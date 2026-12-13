import { EffectRepository, RepositoryPath } from "@website/domain/ApiReference"
import type { GitRevision } from "@website/domain/ApiReferenceSnapshot"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { JSONOutput } from "typedoc"

export const SourceLocation = Schema.Struct({
  path: RepositoryPath,
  line: Schema.Int.check(Schema.isGreaterThan(0)),
  character: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type SourceLocation = typeof SourceLocation.Type
export const ExternalSource = Schema.String.check(
  Schema.makeFilter(
    (value) => {
      const url = URL.parse(value)
      return (
        url !== null &&
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password
      )
    },
    { expected: "an HTTP(S) source URL" },
  ),
)
const isLocation = Schema.is(SourceLocation)
const isExternal = Schema.is(ExternalSource)
const repository = "https://github.com/" + EffectRepository

const isRepositoryUrl = (url: URL) =>
  url.origin === "https://github.com" &&
  url.pathname
    .toLowerCase()
    .startsWith("/" + EffectRepository.toLowerCase() + "/")
const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/")
const decodePath = Option.liftThrowable(decodeURIComponent)

export const PackageSource = Schema.Union([
  Schema.Struct({ directory: RepositoryPath }),
  Schema.Struct({
    url: ExternalSource.check(
      Schema.makeFilter((value) => !isRepositoryUrl(new URL(value))),
    ),
  }),
])
export type PackageSource = typeof PackageSource.Type

// Older raw package manifests only stored a GitHub tree URL.
export function packageSource(directory: string | undefined, value: string) {
  if (directory !== undefined) return { directory }
  const url = URL.parse(value)
  if (url && isRepositoryUrl(url)) {
    const match = /^\/[^/]+\/[^/]+\/tree\/[a-f0-9]{40}\/(.+)$/.exec(
      url.pathname,
    )
    return {
      directory: match
        ? Option.getOrUndefined(decodePath(match[1]!))
        : undefined,
    }
  }
  return { url: value }
}
export function packageSourceUrl(revision: GitRevision, source: PackageSource) {
  return "directory" in source
    ? `${repository}/tree/${revision}/${encodePath(source.directory)}`
    : source.url
}

export function sourceUrl(revision: GitRevision, source: SourceLocation) {
  const path = encodePath(source.path)
  return `${repository}/blob/${revision}/${path}#L${source.line}`
}

// TypeDoc already gives us a repository-relative file and exact position.
// Preserve third-party links and accept legacy snapshots with only a URL.
export function firstSource(
  sources: ReadonlyArray<JSONOutput.SourceReference> | undefined,
) {
  for (const ref of sources ?? []) {
    const url = ref.url && isExternal(ref.url) ? URL.parse(ref.url) : undefined
    if (url && !isRepositoryUrl(url)) return { sourceUrl: url.href }
    const location = {
      path: ref.fileName,
      line: ref.line,
      character: ref.character,
    }
    if (isLocation(location)) return { location, sourceUrl: undefined }
    if (url && ref.fileName === undefined) {
      const legacy = /^\/[^/]+\/[^/]+\/blob\/[a-f0-9]{40}\/(.+)$/.exec(
        url.pathname,
      )
      const line = /^#L([0-9]+)$/.exec(url.hash)
      if (legacy && line) {
        const path = decodePath(legacy[1]!)
        if (Option.isNone(path)) continue
        const fallback = {
          path: path.value,
          line: Number(line[1]),
          character: 0,
        }
        if (isLocation(fallback))
          return { location: fallback, sourceUrl: undefined }
      }
    }
  }
  return { sourceUrl: undefined }
}
