import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { ModuleEntry } from "./Artifacts.ts"

// Only versions safe as a single URL segment. Build metadata is not used by npm.
export const Release = Schema.String.check(
  Schema.isPattern(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  ),
)
export const channelOf = (release: string) => "v" + release.split(".")[0]

export class ReleaseMismatch extends Schema.TaggedError<ReleaseMismatch>()(
  "ReleaseMismatch",
  { release: Release },
) {}

export const releaseEntries = Effect.fn("Release.entries")(function* (
  entries: ReadonlyArray<ModuleEntry>,
  release: string,
) {
  const channel = channelOf(yield* Schema.decodeEffect(Release)(release))
  const selected = entries.filter((entry) => entry.data.version === channel)
  const core = selected.find((entry) => entry.data.packageName === "effect")
  if (
    !core ||
    core.data.packageVersion !== release ||
    selected.some((entry) => entry.data.revision !== core.data.revision)
  ) {
    return yield* new ReleaseMismatch({ release })
  }
  return selected
})

export function apiRoot(channel: string, release?: string) {
  const base = `/docs/${channel}/api`
  return release ? `${base}/releases/${release}` : base
}

const render = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export const Catalog = Schema.Struct({
  releases: Schema.Record(Release, render),
  current: Schema.optional(render),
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
