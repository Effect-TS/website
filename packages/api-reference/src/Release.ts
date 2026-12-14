import * as Schema from "effect/Schema"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Domain from "@website/domain/ApiReference"

export class ReleaseMismatch extends Schema.TaggedError<
  ReleaseMismatch,
  { readonly brand: unique symbol }
>()("ReleaseMismatch", { release: Domain.Release }) {}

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
  releases: Schema.Record(Domain.Release, RenderId),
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
