import * as Crypto from "node:crypto"
import * as Domain from "@website/domain/ApiReference"
import * as ApiReferenceSnapshot from "@website/domain/ApiReferenceSnapshot"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Artifacts from "./Artifacts.ts"
import * as Digest from "./Digest.ts"
import * as GitHub from "./GitHub.ts"
import * as Process from "./Process.ts"

const SnapshotTag = Schema.String.check(
  Schema.isPattern(/^api-reference-[a-f0-9]{64}$/),
)
const ManifestJson = Schema.fromJsonString(ApiReferenceSnapshot.Manifest)

export interface IdentityInput {
  readonly v3: string
  readonly v4: string
  readonly generator?: string | undefined
}

export interface PrepareInput extends IdentityInput {
  readonly eventName: string
  readonly eventRepository?: string | undefined
  readonly eventChannel?: string | undefined
  readonly eventRevision?: string | undefined
  readonly repository: string
}

export interface PackageInput extends IdentityInput {
  readonly data: string
  readonly output: string
  readonly websiteRevision: string
  readonly expectedId: string
}

export interface PublishInput extends IdentityInput {
  readonly repository: string
  readonly assets: string
  readonly expectedId: string
}

export interface PreparedSnapshot {
  readonly v3: ApiReferenceSnapshot.GitRevision
  readonly v4: ApiReferenceSnapshot.GitRevision
  readonly generator: string
  readonly id: ApiReferenceSnapshot.SnapshotId
  readonly tag: string
  readonly published: boolean
  /** Active snapshot a dispatch paired its other channel with. */
  readonly base: string | undefined
  /** How the active snapshot was resolved: marker, latest, or none. */
  readonly activeSource: Active["source"]
}

export interface Active {
  readonly tag: string
  /**
   * `marker` when production recorded it, `latest` before any marker exists,
   * and `none`, with an empty tag, only when allowed and neither exists.
   */
  readonly source: "marker" | "latest" | "none"
  readonly websiteRevision: ApiReferenceSnapshot.GitRevision | undefined
}

export interface RecordActiveInput {
  readonly repository: string
  readonly tag: string
  readonly websiteRevision: string
}

export interface RestoreInput {
  readonly repository: string
  readonly data: string
  readonly tag?: string | undefined
  /** Restore only a snapshot built by this generator; otherwise report a mismatch. */
  readonly requireGenerator?: string | undefined
}

export interface ArchiveTargetsInput {
  readonly repository: string
  /** Snapshot tag the Publish run deployed. */
  readonly tag: string
  /** Website revision the Publish run pinned and production recorded. */
  readonly websiteRevision: string
  readonly eventName: string
  /** The dispatched channel, required for `repository_dispatch`. */
  readonly eventChannel?: string | undefined
  /**
   * Result of the production call: `success` or `failure`. Production may fail
   * after recording the marker, for example when the search sync fails, so
   * the marker decides. After `failure`, when no marker at all names this
   * snapshot at this revision, production never recorded it and nothing is
   * archived. Otherwise a newest marker naming anything else fails.
   */
  readonly productionResult: string
}

/**
 * The releases the previous active snapshot served on each channel this run
 * changed. Archive each from `previous`.
 */
export interface ArchiveTargets {
  /** Whether the newest marker names this run's snapshot and revision. */
  readonly recorded: boolean
  /** Snapshot production served before, empty on the first publication. */
  readonly previous: string
  readonly v3: string | undefined
  readonly v4: string | undefined
}

export interface Restored {
  readonly restored: boolean
  readonly tag: string
}

export class SnapshotError extends Data.TaggedError("SnapshotError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const snapshotId = (
  generator: string,
  v3: ApiReferenceSnapshot.GitRevision,
  v4: ApiReferenceSnapshot.GitRevision,
) =>
  ApiReferenceSnapshot.SnapshotId.make(
    Crypto.createHash("sha256")
      .update(
        JSON.stringify({
          schemaVersion: 1,
          generator,
          channels: { v3, v4 },
        }),
      )
      .digest("hex"),
  )

/**
 * Format step outputs in the `key=value` form GitHub Actions reads from
 * $GITHUB_OUTPUT. A CR or LF would let a value, such as a release read from a
 * manifest, inject further outputs, so such values are refused.
 */
export const formatOutputs = Effect.fnUntraced(function* (
  outputs: Readonly<Record<string, string | boolean | undefined>>,
) {
  const lines: Array<string> = []
  for (const [key, value] of Object.entries(outputs)) {
    const text = String(value ?? "")
    if (/[\r\n]/.test(key + text)) {
      return yield* new SnapshotError({
        message: `Output ${key} must be a single line`,
      })
    }
    lines.push(`${key}=${text}\n`)
  }
  return lines.join("")
})

/** Top-level entries of snapshot data, so stale data may be replaced but an unrelated directory may not. */
const snapshotEntries: ReadonlyArray<string> = ["v3", "v4"]

export class Snapshot extends Context.Service<
  Snapshot,
  {
    readonly prepare: (
      input: PrepareInput,
    ) => Effect.Effect<PreparedSnapshot, SnapshotError>
    readonly package: (
      input: PackageInput,
    ) => Effect.Effect<string, SnapshotError>
    readonly publish: (
      input: PublishInput,
    ) => Effect.Effect<string, SnapshotError>
    /**
     * Identify the snapshot production serves, without checking its release.
     * With allowEmpty, a repository with neither a marker nor a published
     * snapshot yields source `none` instead of failing. Read failures still fail.
     */
    readonly active: (
      repository: string,
      options?: { readonly allowEmpty?: boolean },
    ) => Effect.Effect<Active, SnapshotError>
    /** Mark a published snapshot as the one a verified deployment serves. */
    readonly recordActive: (
      input: RecordActiveInput,
    ) => Effect.Effect<string, SnapshotError>
    /**
     * After production records a Publish run's snapshot, find the releases it
     * replaced. The newest marker must name exactly that snapshot and website
     * revision. A dispatch considers only its own channel, a manual run both.
     */
    readonly archiveTargets: (
      input: ArchiveTargetsInput,
    ) => Effect.Effect<ArchiveTargets, SnapshotError>
    /** Verify a published snapshot and replace the data directory only after it passes. */
    readonly restore: (
      input: RestoreInput,
    ) => Effect.Effect<Restored, SnapshotError>
  }
>()("@website/api-reference/Snapshot", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const process = yield* Process.CommandRunner
    const github = yield* GitHub.GitHub

    const mapSnapshotError =
      (operation: string) =>
      <A, R>(
        effect: Effect.Effect<A, unknown, R>,
      ): Effect.Effect<A, SnapshotError, R> =>
        effect.pipe(
          Effect.mapError((cause) =>
            cause instanceof SnapshotError
              ? cause
              : new SnapshotError({ message: operation, cause }),
          ),
        )

    const decode = <A>(
      schema: Schema.Codec<A, string>,
      value: string,
      name: string,
    ) =>
      Schema.decodeEffect(schema)(value).pipe(
        Effect.mapError(
          (cause) => new SnapshotError({ message: `Invalid ${name}`, cause }),
        ),
      )

    const decodeRevision = (value: string, name: string) =>
      decode(
        ApiReferenceSnapshot.GitRevision,
        value,
        `--${name}; expected a full Git commit SHA`,
      )
    const decodeDigest = (value: string, name: string) =>
      decode(
        ApiReferenceSnapshot.Digest,
        value,
        `--${name}; expected a hexadecimal digest`,
      )
    const decodeSnapshotId = (value: string, name: string) =>
      decode(
        ApiReferenceSnapshot.SnapshotId,
        value,
        `--${name}; expected a snapshot ID`,
      )

    const generatorDigest = Effect.fn("Snapshot.generatorDigest")(function* (
      provided?: string,
    ) {
      if (provided !== undefined && provided.length > 0) {
        return yield* decodeDigest(provided, "generator")
      }
      return yield* Digest.generator.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new SnapshotError({
              message: "Unable to hash generator sources",
              cause,
            }),
        ),
      )
    })

    const identity = Effect.fn("Snapshot.identity")(function* (
      input: IdentityInput,
    ) {
      const v3 = yield* decodeRevision(input.v3, "v3")
      const v4 = yield* decodeRevision(input.v4, "v4")
      const generator = yield* generatorDigest(input.generator)
      return { v3, v4, generator, id: snapshotId(generator, v3, v4) }
    })

    const readManifest = Effect.fn("Snapshot.readManifest")(function* (
      manifestPath: string,
    ) {
      const source = yield* fs.readFileString(manifestPath)
      return yield* Schema.decodeEffect(ManifestJson)(source).pipe(
        Effect.mapError(
          (cause) =>
            new SnapshotError({
              message: `Invalid API reference manifest: ${manifestPath}`,
              cause,
            }),
        ),
      )
    })

    // Check the tree once during preparation and archive validation. Metadata
    // readers can then skip opening the individual TypeDoc files.
    const validateSnapshotTree = Effect.fnUntraced(function* (root: string) {
      if ((yield* fs.lstat(root)).type !== "Directory") {
        return yield* new SnapshotError({
          message: `Expected a snapshot directory at ${root}`,
        })
      }
      const directories = [root]
      for (const directory of directories) {
        for (const entry of yield* fs.readDirectoryEntries(directory)) {
          const file = path.join(directory, entry.name)
          const type =
            entry.type === "Unknown" ? (yield* fs.lstat(file)).type : entry.type
          if (type === "Directory") {
            directories.push(file)
          } else if (type !== "File") {
            return yield* new SnapshotError({
              message: `Unexpected ${type} in API snapshot at ${file}`,
            })
          }
        }
      }
    })

    const validateDatasets = Effect.fn("Snapshot.validateDatasets")(function* (
      dataDirectory: string,
      revisions: {
        readonly v3: ApiReferenceSnapshot.GitRevision
        readonly v4: ApiReferenceSnapshot.GitRevision
      },
    ) {
      yield* validateSnapshotTree(dataDirectory)
      const readChannel = Effect.fnUntraced(function* (channel: "v3" | "v4") {
        const manifestPath = path.join(dataDirectory, channel, "manifest.json")
        const source = yield* fs.readFileString(manifestPath)
        const manifest = yield* Schema.decodeEffect(
          Schema.fromJsonString(Domain.ApiReferenceDatasetManifest),
        )(source).pipe(
          Effect.mapError(
            (cause) =>
              new SnapshotError({
                message: `Invalid API reference dataset manifest: ${manifestPath}`,
                cause,
              }),
          ),
        )
        if (manifest.channel !== channel) {
          return yield* new SnapshotError({
            message: `API reference dataset channel mismatch: ${manifestPath}`,
          })
        }
        if (manifest.revision !== revisions[channel]) {
          return yield* new SnapshotError({
            message: `API reference dataset revision mismatch for ${channel}: expected ${revisions[channel]}, received ${manifest.revision}`,
          })
        }
        return {
          revision: manifest.revision,
          release:
            manifest.release ??
            manifest.packages.find((pkg) => pkg.name === "effect")?.version,
        }
      })
      return yield* Effect.all({ v3: readChannel("v3"), v4: readChannel("v4") })
    })

    const validateManifest = Effect.fn("Snapshot.validateManifest")(function* (
      dataDirectory: string,
      manifestPath: string,
    ) {
      const manifest = yield* readManifest(manifestPath)
      const expectedId = snapshotId(
        manifest.generator,
        manifest.channels.v3.revision,
        manifest.channels.v4.revision,
      )
      if (manifest.snapshotId !== expectedId) {
        return yield* new SnapshotError({
          message: `API reference snapshot ID mismatch: expected ${expectedId}, received ${manifest.snapshotId}`,
        })
      }
      const channels = yield* validateDatasets(dataDirectory, {
        v3: manifest.channels.v3.revision,
        v4: manifest.channels.v4.revision,
      })
      for (const channel of ["v3", "v4"] as const) {
        const expected = manifest.channels[channel].release
        if (expected !== undefined && expected !== channels[channel].release) {
          return yield* new SnapshotError({
            message: "Release mismatch for " + channel,
          })
        }
      }
      return { id: manifest.snapshotId, channels }
    })

    /** A published manifest must reproduce both its own ID and its release tag. */
    const readPublishedManifest = Effect.fn("Snapshot.readPublishedManifest")(
      function* (manifestPath: string, tag: string) {
        const manifest = yield* readManifest(manifestPath)
        const manifestId = snapshotId(
          manifest.generator,
          manifest.channels.v3.revision,
          manifest.channels.v4.revision,
        )
        if (
          manifest.snapshotId !== manifestId ||
          tag !== `api-reference-${manifestId}`
        ) {
          return yield* new SnapshotError({
            message: `Published API reference manifest does not match its release tag: ${tag}`,
          })
        }
        return manifest
      },
    )

    const createManifest = Effect.fn("Snapshot.createManifest")(
      function* (input: {
        readonly data: string
        readonly output: string
        readonly id: ApiReferenceSnapshot.SnapshotId
        readonly generator: string
        readonly v3: ApiReferenceSnapshot.GitRevision
        readonly v4: ApiReferenceSnapshot.GitRevision
        readonly websiteRevision: string
      }) {
        const dataDirectory = path.resolve(input.data)
        const output = path.resolve(input.output)
        const websiteRevision = yield* decodeRevision(
          input.websiteRevision,
          "website-revision",
        )
        const channels = yield* validateDatasets(dataDirectory, {
          v3: input.v3,
          v4: input.v4,
        })
        const now = yield* DateTime.now
        const json = `${JSON.stringify(
          {
            schemaVersion: 1,
            snapshotId: input.id,
            generatedAt: DateTime.formatIso(now),
            websiteRevision,
            generator: input.generator,
            channels,
          },
          null,
          2,
        )}\n`
        yield* Schema.decodeEffect(ManifestJson)(json).pipe(
          Effect.mapError(
            (cause) =>
              new SnapshotError({
                message: `Invalid API reference manifest: ${output}`,
                cause,
              }),
          ),
        )
        yield* fs.writeFileString(output, json)
        return input.id
      },
    )

    const fileDigest = Effect.fn("Snapshot.fileDigest")(function* (
      file: string,
    ) {
      const hash = Crypto.createHash("sha256")
      yield* fs
        .stream(file)
        .pipe(
          Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))),
        )
      return hash.digest("hex")
    })

    /** Check the archive checksum, then extract and validate it under destination. */
    const extractAssets = Effect.fn("Snapshot.extractAssets")(function* (
      directory: string,
      expectedId: string,
      destination: string,
    ) {
      const archive = path.join(directory, "api-reference.tar.gz")
      const checksum = (yield* fs.readFileString(
        path.join(directory, "api-reference.sha256"),
      )).trim()
      const match = /^([a-f0-9]{64})\s+api-reference\.tar\.gz$/.exec(checksum)
      if (match === null) {
        return yield* new SnapshotError({
          message: "API reference snapshot checksum file is invalid",
        })
      }
      const actual = yield* fileDigest(archive)
      if (actual !== match[1]) {
        return yield* new SnapshotError({
          message: `API reference snapshot checksum mismatch: expected ${match[1]}, received ${actual}`,
        })
      }
      yield* process.run("tar", ["-xzf", archive, "-C", destination])
      const { id, channels } = yield* validateManifest(
        path.join(destination, "api-reference"),
        path.join(directory, "manifest.json"),
      )
      if (id !== expectedId) {
        return yield* new SnapshotError({
          message: `API reference snapshot assets do not match the expected ID: expected ${expectedId}, received ${id}`,
        })
      }
      return channels
    })

    const validateAssets = Effect.fn("Snapshot.validateAssets")(function* (
      directory: string,
      expectedId: string,
    ) {
      const destination = yield* fs.makeTempDirectoryScoped({
        prefix: "api-reference-assets-",
      })
      return yield* extractAssets(directory, expectedId, destination)
    }, Effect.scoped)

    const unpublished =
      "No valid published API reference snapshot is available. Publish one with the API reference workflow before deploying."

    // Undefined only when neither a marker nor a published snapshot exists.
    const findActive = Effect.fn("Snapshot.findActive")(function* (
      repository: string,
    ) {
      const marker = yield* github.activeSnapshot(repository)
      if (marker !== undefined) {
        return { ...marker, source: "marker" } satisfies Active
      }
      // Before production records its first marker, keep the old behavior.
      const latest = yield* github.latestPublishedSnapshot(repository)
      if (latest === undefined) {
        return undefined
      }
      return {
        tag: latest,
        source: "latest",
        websiteRevision: undefined,
      } satisfies Active
    })

    const activeSnapshot = Effect.fn("Snapshot.activeSnapshot")(function* (
      repository: string,
    ) {
      const found = yield* findActive(repository)
      if (found === undefined) {
        return yield* new SnapshotError({ message: unpublished })
      }
      return found
    })

    const verifyPublishedRelease = Effect.fnUntraced(function* (
      repository: string,
      tag: string,
    ) {
      const release = yield* github.releaseState(repository, tag)
      if (release === undefined || release.isDraft || release.isPrerelease) {
        return yield* new SnapshotError({
          message: `API reference snapshot must be a published, non-prerelease release: ${tag}`,
        })
      }
      return release
    })

    // An explicit tag never reads the marker, so archives and rollbacks work
    // even when the marker is missing or unreadable.
    const resolveTag = Effect.fn("Snapshot.resolveTag")(function* (
      repository: string,
      requested?: string,
    ) {
      const tag =
        requested === undefined || requested.length === 0
          ? (yield* activeSnapshot(repository)).tag
          : yield* decode(SnapshotTag, requested, "--tag")
      yield* verifyPublishedRelease(repository, tag)
      return tag
    })

    const prepare = Effect.fn("Snapshot.prepare")(function* (
      input: PrepareInput,
    ) {
      let v3 = input.v3
      let v4 = input.v4
      let base: string | undefined
      let active: Active | undefined
      let verifiedBase:
        | { readonly tag: string; readonly release: GitHub.ReleaseState }
        | undefined

      if (input.eventName === "repository_dispatch") {
        if (input.eventRepository !== Domain.EffectRepository) {
          return yield* new SnapshotError({
            message:
              "API reference dispatch must identify Effect-TS/effect as its source repository",
          })
        }
        const revision = yield* decodeRevision(
          input.eventRevision ?? "",
          "event-revision",
        )
        if (input.eventChannel !== "v3" && input.eventChannel !== "v4") {
          return yield* new SnapshotError({
            message: "API reference dispatch channel must be v3 or v4",
          })
        }
        // Pair with what production serves, not the newest release, so a
        // release whose deployment failed cannot carry the other channel.
        active = yield* findActive(input.repository)
        if (active === undefined) {
          return yield* new SnapshotError({
            message:
              "No published API reference snapshot is available. Run this workflow manually with both released revisions to create the initial snapshot.",
          })
        }
        const previousTag = active.tag
        const previousRelease = yield* verifyPublishedRelease(
          input.repository,
          previousTag,
        )
        verifiedBase = { tag: previousTag, release: previousRelease }
        base = previousTag
        const previous = yield* Effect.scoped(
          Effect.gen(function* () {
            const directory = yield* fs.makeTempDirectoryScoped({
              prefix: "api-reference-manifest-",
            })
            yield* github.downloadAssets(
              input.repository,
              previousTag,
              directory,
              ["manifest.json"],
            )
            return yield* readPublishedManifest(
              path.join(directory, "manifest.json"),
              previousTag,
            )
          }),
        )
        // A replay is safe. A delayed or divergent dispatch must not move a
        // channel backwards. Explicit workflow_dispatch remains the rollback path.
        const prior = previous.channels[input.eventChannel].revision
        if (prior !== revision) {
          const status = yield* process.run("gh", [
            "api",
            `repos/${Domain.EffectRepository}/compare/${prior}...${revision}?per_page=1`,
            "--jq",
            ".status",
          ])
          if (status.trim() !== "ahead") {
            return yield* new SnapshotError({
              message: `Refusing to move ${input.eventChannel} from ${prior} to ${revision} (${status.trim()}). Use a manual dispatch for a rollback.`,
            })
          }
        }
        v3 =
          input.eventChannel === "v3" ? revision : previous.channels.v3.revision
        v4 =
          input.eventChannel === "v4" ? revision : previous.channels.v4.revision
      }

      const identity_ = yield* identity({
        v3,
        v4,
        generator: input.generator,
      })
      const tag = `api-reference-${identity_.id}`

      if (input.eventName !== "repository_dispatch") {
        active = yield* findActive(input.repository)
      }

      const activeSource: Active["source"] = active?.source ?? "none"
      const release =
        verifiedBase?.tag === tag
          ? verifiedBase.release
          : yield* github.releaseState(input.repository, tag)
      const published =
        release !== undefined && !release.isDraft && !release.isPrerelease

      // Without a marker, production serves the newest release, so publishing
      // a new release here would switch production even if deployment fails.
      // Already-published pins and the first publication (source=none) stay allowed.
      if (!published && activeSource === "latest") {
        return yield* new SnapshotError({
          message:
            "API reference snapshots exist, but production has not recorded which one it serves. Run Production Deployment on main once, then run this workflow again: gh workflow run production.yml --ref main",
        })
      }

      return {
        ...identity_,
        tag,
        published,
        base,
        activeSource,
      } satisfies PreparedSnapshot
    }, mapSnapshotError("Unable to prepare API reference snapshot"))

    const package_ = Effect.fn("Snapshot.package")(function* (
      input: PackageInput,
    ) {
      const data = path.resolve(input.data)
      if (path.basename(data) !== "api-reference") {
        return yield* new SnapshotError({
          message: "--data must identify an api-reference directory",
        })
      }
      const output = path.resolve(input.output)
      const identity_ = yield* identity(input)
      const expectedId = yield* decodeSnapshotId(
        input.expectedId,
        "expected-id",
      )
      if (identity_.id !== expectedId) {
        return yield* new SnapshotError({
          message: `API reference snapshot ID changed before packaging: expected ${expectedId}, received ${identity_.id}`,
        })
      }
      yield* fs.makeDirectory(output, { recursive: true })
      yield* createManifest({
        data,
        output: path.join(output, "manifest.json"),
        id: identity_.id,
        generator: identity_.generator,
        v3: identity_.v3,
        v4: identity_.v4,
        websiteRevision: input.websiteRevision,
      })
      const archive = path.join(output, "api-reference.tar.gz")
      yield* process.run("tar", [
        "-czf",
        archive,
        "-C",
        path.dirname(data),
        path.basename(data),
      ])
      const checksum = yield* fileDigest(archive)
      yield* fs.writeFileString(
        path.join(output, "api-reference.sha256"),
        `${checksum}  api-reference.tar.gz\n`,
      )
      return identity_.id
    }, mapSnapshotError("Unable to package API reference snapshot"))

    const publish = Effect.fn("Snapshot.publish")(function* (
      input: PublishInput,
    ) {
      const identity_ = yield* identity(input)
      const expectedId = yield* decodeSnapshotId(
        input.expectedId,
        "expected-id",
      )
      if (identity_.id !== expectedId) {
        return yield* new SnapshotError({
          message: `API reference snapshot ID changed before publishing: expected ${expectedId}, received ${identity_.id}`,
        })
      }
      const assets = path.resolve(input.assets)
      const channels = yield* validateAssets(assets, expectedId)
      for (const [channel, channelIdentity] of Object.entries(channels)) {
        yield* github.verifyReleaseTag(
          channel,
          channelIdentity.release,
          channelIdentity.revision,
        )
      }
      const tag = `api-reference-${identity_.id}`
      const release = yield* github.releaseState(input.repository, tag)
      if (release !== undefined && !release.isDraft) {
        if (release.isPrerelease) {
          return yield* new SnapshotError({
            message: `API reference snapshot is a prerelease: ${tag}`,
          })
        }
        return tag
      }
      if (release?.isDraft === true) {
        yield* github.deleteRelease(input.repository, tag)
      }
      yield* github.publishRelease({
        repository: input.repository,
        tag,
        id: identity_.id,
        v3: identity_.v3,
        v4: identity_.v4,
        assets,
      })
      return tag
    }, mapSnapshotError("Unable to publish API reference snapshot"))

    const active = Effect.fn("Snapshot.active")(function* (
      repository: string,
      options?: { readonly allowEmpty?: boolean },
    ) {
      if (options?.allowEmpty === true) {
        const found = yield* findActive(repository)
        return (
          found ?? {
            tag: "",
            source: "none" as const,
            websiteRevision: undefined,
          }
        )
      }
      return yield* activeSnapshot(repository)
    }, mapSnapshotError("Unable to read the active API reference snapshot"))

    const recordActive = Effect.fn("Snapshot.recordActive")(
      function* (input: RecordActiveInput) {
        const tag = yield* decode(SnapshotTag, input.tag, "--tag")
        const websiteRevision = yield* decodeRevision(
          input.websiteRevision,
          "website-revision",
        )
        yield* verifyPublishedRelease(input.repository, tag)
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "api-reference-manifest-",
        })
        yield* github.downloadAssets(input.repository, tag, directory, [
          "manifest.json",
        ])
        yield* readPublishedManifest(path.join(directory, "manifest.json"), tag)
        const recorded = yield* github.recordActiveSnapshot(input.repository, {
          tag,
          websiteRevision,
        })
        if (
          recorded.tag !== tag ||
          recorded.websiteRevision !== websiteRevision
        ) {
          return yield* new SnapshotError({
            message: `Active API reference snapshot recorded as ${recorded.tag} instead of ${tag}`,
          })
        }
        return tag
      },
      Effect.scoped,
      mapSnapshotError("Unable to record the active API reference snapshot"),
    )

    const publishedManifest = Effect.fnUntraced(function* (
      repository: string,
      tag: string,
    ) {
      yield* verifyPublishedRelease(repository, tag)
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "api-reference-manifest-",
      })
      yield* github.downloadAssets(repository, tag, directory, [
        "manifest.json",
      ])
      return yield* readPublishedManifest(
        path.join(directory, "manifest.json"),
        tag,
      )
    })

    const archiveTargets = Effect.fn("Snapshot.archiveTargets")(
      function* (input: ArchiveTargetsInput) {
        const tag = yield* decode(SnapshotTag, input.tag, "--tag")
        const websiteRevision = yield* decodeRevision(
          input.websiteRevision,
          "website-revision",
        )
        const { productionResult } = input
        if (productionResult !== "success" && productionResult !== "failure") {
          return yield* new SnapshotError({
            message: "--production-result must be success or failure",
          })
        }
        let channels: ReadonlyArray<"v3" | "v4">
        if (input.eventName === "repository_dispatch") {
          if (input.eventChannel !== "v3" && input.eventChannel !== "v4") {
            return yield* new SnapshotError({
              message: "API reference dispatch channel must be v3 or v4",
            })
          }
          channels = [input.eventChannel]
        } else if (input.eventName === "workflow_dispatch") {
          channels = ["v3", "v4"]
        } else {
          return yield* new SnapshotError({
            message:
              "--event-name must be repository_dispatch or workflow_dispatch",
          })
        }
        const change = yield* github.activeSnapshotChange(input.repository)
        const empty = { previous: "", v3: undefined, v4: undefined }
        // Another deployment may have recorded a newer marker since. What it
        // replaced is then no longer this run's to archive.
        if (
          change === undefined ||
          change.current.tag !== tag ||
          change.current.websiteRevision !== websiteRevision
        ) {
          // A failed production call that never recorded this snapshot
          // replaced nothing. Deploying it again archives then. One that did
          // record it before a newer marker landed fails below instead, so
          // its archives are not skipped without a trace.
          if (
            productionResult === "failure" &&
            !(yield* github.hasActiveMarker(input.repository, {
              tag,
              websiteRevision,
            }))
          ) {
            return { recorded: false, ...empty }
          }
          return yield* new SnapshotError({
            message: `The active marker does not name ${tag} at ${websiteRevision}, so this run cannot tell which releases it replaced`,
          })
        }
        if (change.previous === undefined) {
          return { recorded: true, ...empty }
        }
        const previous = change.previous.tag
        const before = yield* publishedManifest(input.repository, previous)
        const after = yield* publishedManifest(input.repository, tag)
        const targets: { v3?: string; v4?: string } = {}
        for (const channel of channels) {
          const old = before.channels[channel]
          const current = after.channels[channel]
          // Manifests published before releases were recorded have none. A
          // channel at the same revision serves the same release regardless.
          if (
            old.revision === current.revision &&
            (old.release === undefined || old.release === current.release)
          ) {
            continue
          }
          // The release becomes an output, so it must be a single exact
          // version of this channel, and not the one production now serves.
          if (!ReleaseVersion.belongsTo(channel, old.release)) {
            return yield* new SnapshotError({
              message: `${previous} records no valid ${channel} release to archive`,
            })
          }
          if (old.release === current.release) {
            return yield* new SnapshotError({
              message: `${channel} changed revision but kept release ${old.release}, which production still serves`,
            })
          }
          targets[channel] = old.release
        }
        return { recorded: true, ...empty, previous, ...targets }
      },
      Effect.scoped,
      mapSnapshotError("Unable to resolve API reference archive targets"),
    )

    const restore = Effect.fn("Snapshot.restore")(
      function* (input: RestoreInput) {
        const tag = yield* resolveTag(input.repository, input.tag)
        const required =
          input.requireGenerator === undefined ||
          input.requireGenerator.length === 0
            ? undefined
            : yield* decodeDigest(input.requireGenerator, "require-generator")
        const assets = yield* fs.makeTempDirectoryScoped({
          prefix: "api-reference-snapshot-",
        })
        // The manifest decides compatibility before the archive is fetched.
        yield* github.downloadAssets(input.repository, tag, assets, [
          "manifest.json",
        ])
        const manifest = yield* readPublishedManifest(
          path.join(assets, "manifest.json"),
          tag,
        )
        if (required !== undefined && manifest.generator !== required) {
          return { restored: false, tag }
        }
        yield* github.downloadAssets(input.repository, tag, assets, [
          "api-reference.tar.gz",
          "api-reference.sha256",
        ])
        // Verify in a staging directory beside the target, then swap it in.
        const staging = yield* Artifacts.stageBeside(
          input.data,
          snapshotEntries,
        )
        yield* extractAssets(assets, manifest.snapshotId, staging)
        yield* Artifacts.swapDirectory(
          path.join(staging, "api-reference"),
          input.data,
          snapshotEntries,
        )
        return { restored: true, tag }
      },
      Effect.scoped,
      Effect.catchTag("ReplaceError", (cause) =>
        Effect.fail(new SnapshotError({ message: cause.message, cause })),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      mapSnapshotError("Unable to restore API reference snapshot"),
    )

    return {
      active,
      archiveTargets,
      package: package_,
      prepare,
      publish,
      recordActive,
      restore,
    }
  }),
}) {}

export const layer = Layer.effect(Snapshot, Snapshot.make).pipe(
  Layer.provide(Layer.merge(GitHub.layer, Process.layer)),
)
