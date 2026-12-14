import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Domain from "@website/domain/ApiReference"
import * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import type * as PlatformError from "effect/PlatformError"
import type * as ApiReferenceDataset from "./ApiReferenceDataset.ts"
import * as Arr from "effect/Array"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Artifacts from "./Artifacts.ts"
import * as Digest from "./Digest.ts"
import * as ModuleDocument from "./ModuleDocument.ts"
import * as Release from "./Release.ts"
import * as SourceLocation from "./SourceLocation.ts"

export class Dataset extends Context.Service<
  Dataset,
  {
    /** Checks the dataset ID, stored bytes and manifest before exposing any channels. */
    readonly load: (id: string) => Effect.Effect<Manifest, ReadError>

    /** Groups compiled modules by channel and package, validates the manifest and stores it by digest. */
    readonly save: (
      modules: ReadonlyArray<CompiledModule>,
    ) => Effect.Effect<
      StoredDataset,
      Schema.SchemaError | PlatformError.PlatformError
    >

    /** Verifies a document and resolves links for the selected revision and API root. */
    readonly readDocument: (
      entry: ModuleDocument.ModuleEntry,
      root?: string,
    ) => Effect.Effect<ModuleDocument.ModuleDocument, ReadError>
  }
>()("@website/api-reference/Dataset") {}

type ReadError = Artifacts.ReadError | Schema.SchemaError
export interface StoredDataset {
  readonly manifest: Manifest
  readonly id: Digest.DatasetId
}

export interface CompiledModule {
  readonly data: ApiReferenceDataset.ApiReferenceDatasetEntry["data"]
  readonly packageSource: SourceLocation.PackageSource
  readonly digest: Digest.ModuleDigest
}

const Package = Schema.Struct({
  name: Schema.NonEmptyString,
  slug: Domain.PackageSlug,
  version: Schema.NonEmptyString,
  description: Schema.String,
  npmUrl: Schema.String,
  source: SourceLocation.PackageSource,
  modules: Schema.NonEmptyArray(
    Schema.Struct({ path: Domain.ModulePath, digest: Digest.ModuleDigest }),
  ),
})

export type Package = typeof Package.Type
const Channel = Schema.Struct({
  repository: Schema.Literal(Domain.EffectRepository),
  revision: Snapshot.GitRevision,
  // Local, package-only builds can omit the core package.
  release: Schema.optional(Domain.Release),
  packages: Schema.NonEmptyArray(Package),
})

export type Channel = typeof Channel.Type

function duplicate<T>(items: ReadonlyArray<T>, key: (item: T) => string) {
  const seen = new Set<string>()
  for (const item of items) {
    const value = key(item)
    if (seen.has(value)) {
      return value
    }
    seen.add(value)
  }
  return undefined
}

function validateChannel(version: string, channel: Channel) {
  const core = channel.packages.find((pkg) => pkg.name === "effect")
  if (
    core?.version !== channel.release ||
    (channel.release && ReleaseVersion.channelOf(channel.release) !== version)
  ) {
    return "Invalid release identity for " + version
  }
  const name = duplicate(channel.packages, (pkg) => pkg.name)
  if (name) {
    return `Duplicate package name ${name} in ${version}`
  }
  const slug = duplicate(channel.packages, (pkg) => pkg.slug)
  if (slug) {
    return `Duplicate package slug ${slug} in ${version}`
  }
  for (const pkg of channel.packages) {
    const path = duplicate(pkg.modules, (module) => module.path)
    if (path) {
      return `Duplicate module ${path} in ${version}/${pkg.name}`
    }
  }
  return undefined
}

export const Manifest = Schema.Struct({
  format: Schema.Literal(3),
  channels: Schema.Record(Domain.Version, Channel),
}).check(
  Schema.makeFilter(({ channels }) => {
    for (const [version, channel] of Object.entries(channels)) {
      const error = validateChannel(version, channel)
      if (error) {
        return error
      }
    }
    return Object.keys(channels).length > 0 || "Expected at least one channel"
  }),
)
export type Manifest = typeof Manifest.Type

function groups(
  modules: ReadonlyArray<CompiledModule>,
  key: (entry: CompiledModule) => string,
) {
  return Array.from(Map.groupBy(modules, key).values()).filter(
    Arr.isArrayNonEmpty,
  )
}

function buildPackage(modules: Arr.NonEmptyArray<CompiledModule>) {
  const { data, packageSource } = modules[0]
  return {
    slug: data.packageSlug,
    name: data.packageName,
    version: data.packageVersion,
    description: data.packageDescription,
    npmUrl: data.packageNpmUrl,
    source: packageSource,
    modules: modules.map(({ data, digest }) => ({
      path: data.modulePath,
      digest,
    })),
  }
}

function buildManifest(modules: ReadonlyArray<CompiledModule>) {
  const channels = groups(modules, (entry) => entry.data.version).map(
    (entries) => {
      const { version, revision } = entries[0].data
      const packages = groups(entries, (entry) => entry.data.packageSlug).map(
        buildPackage,
      )
      return [
        version,
        {
          repository: Domain.EffectRepository,
          revision,
          release: packages.find((pkg) => pkg.name === "effect")?.version,
          packages,
        },
      ]
    },
  )
  return { format: 3, channels: Object.fromEntries(channels) }
}

const make = Effect.gen(function* () {
  const store = yield* Artifacts.ArtifactStore
  const decodeId = Schema.decodeEffect(Digest.DatasetId)
  const manifestJson = Schema.fromJsonString(Manifest)
  const decodeManifest = Schema.decodeEffect(manifestJson)
  const encodeManifest = Schema.encodeEffect(manifestJson)
  const validateManifest = Schema.decodeUnknownEffect(Manifest)
  const decodeDocument = Schema.decodeEffect(ModuleDocument.documentJson)

  const load = Effect.fn("Dataset.load")(function* (id: string) {
    const hash = yield* decodeId(id)
    return yield* decodeManifest(
      yield* store.readVerified(`datasets/${hash}.json`, hash),
    )
  })

  const save = Effect.fn("Dataset.save")(function* (
    modules: ReadonlyArray<CompiledModule>,
  ) {
    const manifest = yield* validateManifest(buildManifest(modules))
    const content = yield* encodeManifest(manifest)
    const id = Digest.DatasetId.make(Digest.digest(content))
    yield* store.write(`datasets/${id}.json`, content)
    return { manifest, id }
  })

  const readDocument = Effect.fn("Dataset.readDocument")(function* (
    entry: ModuleDocument.ModuleEntry,
    root?: string,
  ) {
    const content = yield* store.readVerified(
      Artifacts.objectKey(entry.digest),
      entry.digest,
    )
    const document = yield* decodeDocument(content)
    const base = Release.apiRoot(entry.data.version)
    return ModuleDocument.mapDocumentation(
      document,
      entry.data.revision,
      (html) =>
        root ? html.replaceAll(`href="${base}/`, `href="${root}/`) : html,
    )
  })

  return Dataset.of({ load, save, readDocument })
})

export const layer = Layer.effect(Dataset, make)

/** Select the exact core release for an archive. Current builds use all channels. */
export const releaseChannels = Effect.fn("ApiReference.releaseChannels")(
  function* (manifest: Manifest, release: string) {
    const version = ReleaseVersion.channelOf(
      yield* Schema.decodeEffect(Domain.Release)(release),
    )
    const channel = manifest.channels[version]
    if (channel?.release !== release) {
      return yield* new Release.ReleaseMismatch({ release })
    }
    return { [version]: channel }
  },
)

// Expand only at consumer boundaries. Each stored module has just a path and a hash.
export function moduleEntries(
  channels: Manifest["channels"],
): ReadonlyArray<ModuleDocument.ModuleEntry> {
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
          packageSourceUrl: SourceLocation.packageSourceUrl(
            channel.revision,
            pkg.source,
          ),
          packageNpmUrl: pkg.npmUrl,
          packageModuleCount: pkg.modules.length,
          modulePath: path,
        },
      })),
    ),
  )
}
