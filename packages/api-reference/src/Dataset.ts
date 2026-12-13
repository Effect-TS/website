import { PackageSource, packageSourceUrl } from "./SourceLocation.ts"
import { Effect, Schema } from "effect"
import {
  ModulePath,
  PackageSlug,
  EffectRepository,
  Release,
  Version,
  channelOf,
} from "@website/domain/ApiReference"
import { GitRevision } from "@website/domain/ApiReferenceSnapshot"
import {
  DatasetId,
  ModuleDigest,
  readVerified,
  type ModuleEntry,
} from "./Artifacts.ts"
import { ReleaseMismatch } from "./Release.ts"

const Package = Schema.Struct({
  name: Schema.NonEmptyString,
  slug: PackageSlug,
  version: Schema.NonEmptyString,
  description: Schema.String,
  npmUrl: Schema.String,
  source: PackageSource,
  modules: Schema.NonEmptyArray(
    Schema.Struct({ path: ModulePath, digest: ModuleDigest }),
  ),
})
const Channel = Schema.Struct({
  repository: Schema.Literal(EffectRepository),
  revision: GitRevision,
  // Local, package-only builds can omit the core package.
  release: Schema.optional(Release),
  packages: Schema.NonEmptyArray(Package),
})
export type Channel = typeof Channel.Type
export const Manifest = Schema.Struct({
  format: Schema.Literal(3),
  channels: Schema.Record(Version, Channel),
}).check(
  Schema.makeFilter(({ channels }) => {
    for (const [version, channel] of Object.entries(channels)) {
      const core = channel.packages.find((pkg) => pkg.name === "effect")
      if (
        core?.version !== channel.release ||
        (channel.release && channelOf(channel.release) !== version)
      )
        return "Invalid release identity for " + version
      if (
        new Set(channel.packages.map((p) => p.name)).size !==
        channel.packages.length
      )
        return "Duplicate package name in " + version
      for (const pkg of channel.packages) {
        if (new Set(pkg.modules.map((m) => m.path)).size !== pkg.modules.length)
          return "Duplicate module in " + pkg.name
      }
      if (
        new Set(channel.packages.map((p) => p.slug)).size !==
        channel.packages.length
      )
        return "Duplicate package slug in " + version
    }
    return Object.keys(channels).length > 0 || "Expected at least one channel"
  }),
)
export type Manifest = typeof Manifest.Type
export const manifestJson = Schema.fromJsonString(Manifest)
const decodeManifest = Schema.decodeEffect(manifestJson)

export const loadDataset = Effect.fn("ApiReference.loadDataset")(function* (
  id: string,
) {
  const hash = yield* Schema.decodeEffect(DatasetId)(id)
  return yield* decodeManifest(
    yield* readVerified(`datasets/${hash}.json`, hash),
  )
})

export const releaseChannels = Effect.fn("ApiReference.releaseChannels")(
  function* (manifest: Manifest, release: string) {
    const version = channelOf(yield* Schema.decodeEffect(Release)(release))
    const channel = manifest.channels[version]
    if (channel?.release !== release)
      return yield* new ReleaseMismatch({ release })
    return { [version]: channel }
  },
)

// Expand only at consumer boundaries. Each stored module has just a path and a hash.
export function moduleEntries(
  channels: Manifest["channels"],
): ReadonlyArray<ModuleEntry> {
  return Object.entries(channels).flatMap(([version, channel]) =>
    channel.packages.flatMap((pkg) =>
      pkg.modules.map(({ path, digest }) => ({
        id: [version, pkg.slug, path].join("/"),
        digest,
        data: {
          version,
          revision: channel.revision,
          packageName: pkg.name,
          packageVersion: pkg.version,
          packageSlug: pkg.slug,
          packageDescription: pkg.description,
          packageSourceUrl: packageSourceUrl(channel.revision, pkg.source),
          packageNpmUrl: pkg.npmUrl,
          packageModuleCount: pkg.modules.length,
          modulePath: path,
        },
      })),
    ),
  )
}
