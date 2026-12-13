import * as Schema from "effect/Schema"
import { Release, channelOf } from "@website/domain/ApiReference"
export { Release, channelOf }

export class ReleaseMismatch extends Schema.TaggedError<ReleaseMismatch>()(
  "ReleaseMismatch",
  { release: Release },
) {}

export function apiRoot(channel: string, release?: string) {
  const base = `/docs/${channel}/api`
  return release ? `${base}/releases/${release}` : base
}

export const RenderId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("RenderId"))
export const Catalog = Schema.Struct({
  releases: Schema.Record(Release, RenderId),
  current: Schema.optional(RenderId),
})
export type Catalog = typeof Catalog.Type

export function pageKey(catalog: Catalog, channel: string, path: string) {
  const [prefix, release] = path.split("/")
  const id =
    prefix === "releases"
      ? release && Schema.is(Release)(release) && channelOf(release) === channel
        ? catalog.releases[release]
        : undefined
      : catalog.current
  if (
    !id ||
    path
      .split("/")
      .some((part) => part === ".." || part === "." || part.includes("\\"))
  )
    return undefined
  return `renders/${id}/docs/${channel}/api${path ? "/" + path : ""}/index.html`
}
