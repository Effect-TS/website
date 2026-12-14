import * as Digest from "./Digest.ts"
import { createHash } from "node:crypto"
import {
  ApiReferenceDatasetManifest,
  EffectRepository,
} from "@website/domain/ApiReference"
import {
  Manifest,
  Digest as SnapshotDigest,
  GitRevision,
  SnapshotId,
} from "@website/domain/ApiReferenceSnapshot"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { stageBeside, swapDirectory } from "./Artifacts.ts"
import { GitHub, layer as layerGitHub } from "./GitHub.ts"
import { CommandRunner, layer as layerCommandRunner } from "./Process.ts"

const SnapshotTag = Schema.String.check(
  Schema.isPattern(/^api-reference-[a-f0-9]{64}$/),
)
const ManifestJson = Schema.fromJsonString(Manifest)

export interface IdentityInput {
  readonly v3: string
  readonly v4: string
  readonly generator?: string | undefined
}

export interface CreateInput extends IdentityInput {
  readonly data: string
  readonly output: string
  readonly websiteRevision: string
}

export interface PrepareInput extends IdentityInput {
  readonly eventName: string
  readonly eventRepository?: string | undefined
  readonly eventChannel?: string | undefined
  readonly eventRevision?: string | undefined
  readonly repository: string
}

export interface PackageInput extends CreateInput {
  readonly expectedId: string
}

export interface PublishInput extends IdentityInput {
  readonly repository: string
  readonly assets: string
  readonly expectedId: string
}

export interface PreparedSnapshot {
  readonly v3: GitRevision
  readonly v4: GitRevision
  readonly generator: string
  readonly id: SnapshotId
  readonly tag: string
  readonly published: boolean
  /** Active snapshot a dispatch paired its other channel with. */
  readonly base: string | undefined
}

export interface Active {
  readonly tag: string
  /**
   * `marker` when production recorded it, `latest` before any marker exists,
   * and `none`, with an empty tag, only when allowed and neither exists.
   */
  readonly source: "marker" | "latest" | "none"
  readonly websiteRevision: GitRevision | undefined
}

export interface RecordActiveInput {
  readonly repository: string
  readonly tag: string
  readonly websiteRevision: string
}

/** Workflows that prepare API reference data, each with its own inputs. */
export const Mode = Schema.Literals([
  "preview",
  "production",
  "publish",
  "archive",
])
export type Mode = typeof Mode.Type

/** Raw action inputs. An empty string means the input was not supplied. */
export interface PlanInput {
  readonly mode: string
  readonly snapshot: string
  readonly v3: string
  readonly v4: string
  readonly compile: string
}

export interface Plan {
  readonly mode: Mode
  /** Exact snapshot tag, empty for the latest published snapshot. */
  readonly snapshot: string
  readonly restore: boolean
  /** Generate from source when no snapshot was restored. */
  readonly generate: boolean
  readonly v3Ref: string
  readonly v4Ref: string
  readonly compile: boolean
  /** Local generator digest, only when this mode may generate. */
  readonly generator: string | undefined
  /** Local compiler digest, only when this mode compiles. */
  readonly compiler: string | undefined
}

export interface RestoreInput {
  readonly repository: string
  readonly data: string
  readonly tag?: string | undefined
  /** Restore only a snapshot built by this generator; otherwise report a mismatch. */
  readonly requireGenerator?: string | undefined
}

export interface Restored {
  readonly restored: boolean
  readonly tag: string
  /** Generator digest recorded in the published manifest. */
  readonly generator: string
}

export interface DescribeInput {
  readonly data: string
  readonly generator?: string | undefined
  /** Published tag the data was restored from, empty for generated data. */
  readonly tag?: string | undefined
  readonly v3?: string | undefined
  readonly v4?: string | undefined
}

export interface ChannelIdentity {
  readonly revision: GitRevision
  readonly release: string | undefined
}

export interface Description {
  readonly source: "snapshot" | "generated"
  readonly tag: string | undefined
  readonly id: SnapshotId
  readonly generator: string
  readonly channels: {
    readonly v3: ChannelIdentity
    readonly v4: ChannelIdentity
  }
  /** Snapshot tag, or `generated`, for keying caches derived from the data. */
  readonly cacheIdentity: string
}

export class SnapshotError extends Data.TaggedError("SnapshotError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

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
    readonly id: (input: IdentityInput) => Effect.Effect<string, SnapshotError>
    readonly create: (input: CreateInput) => Effect.Effect<void, SnapshotError>
    readonly validate: (
      data: string,
      manifest: string,
    ) => Effect.Effect<string, SnapshotError>
    readonly prepare: (
      input: PrepareInput,
    ) => Effect.Effect<PreparedSnapshot, SnapshotError>
    readonly package: (
      input: PackageInput,
    ) => Effect.Effect<string, SnapshotError>
    readonly publish: (
      input: PublishInput,
    ) => Effect.Effect<string, SnapshotError>
    /** Resolve an exact tag, or the active snapshot when none is given. */
    readonly resolve: (
      repository: string,
      tag?: string,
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
    /** Validate action inputs for one mode and select its steps. */
    readonly plan: (input: PlanInput) => Effect.Effect<Plan, SnapshotError>
    /** Verify a published snapshot and replace the data directory only after it passes. */
    readonly restore: (
      input: RestoreInput,
    ) => Effect.Effect<Restored, SnapshotError>
    /** Identify restored or generated data, checking any expected tag and revisions. */
    readonly describe: (
      input: DescribeInput,
    ) => Effect.Effect<Description, SnapshotError>
  }
>()("@website/api-reference/Snapshot", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const process = yield* CommandRunner
    const github = yield* GitHub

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
      decode(GitRevision, value, `--${name}; expected a full Git commit SHA`)
    const decodeDigest = (value: string, name: string) =>
      decode(SnapshotDigest, value, `--${name}; expected a hexadecimal digest`)
    const decodeSnapshotId = (value: string, name: string) =>
      decode(SnapshotId, value, `--${name}; expected a snapshot ID`)

    const snapshotId = (generator: string, v3: GitRevision, v4: GitRevision) =>
      SnapshotId.make(
        createHash("sha256")
          .update(
            JSON.stringify({
              schemaVersion: 1,
              generator,
              channels: { v3, v4 },
            }),
          )
          .digest("hex"),
      )

    const sourceDigest = (
      digest: Effect.Effect<string, unknown, FileSystem.FileSystem | Path.Path>,
      name: string,
    ) =>
      digest.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new SnapshotError({
              message: `Unable to hash ${name} sources`,
              cause,
            }),
        ),
      )

    const generatorDigest = Effect.fn("Snapshot.generatorDigest")(function* (
      provided?: string,
    ) {
      if (provided !== undefined && provided.length > 0) {
        return yield* decodeDigest(provided, "generator")
      }
      return yield* sourceDigest(Digest.generator, "generator")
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

    // Without expected revisions, the datasets supply their own.
    const validateDatasets = Effect.fn("Snapshot.validateDatasets")(function* (
      dataDirectory: string,
      revisions:
        | { readonly v3: GitRevision; readonly v4: GitRevision }
        | undefined,
    ) {
      yield* validateSnapshotTree(dataDirectory)
      const readChannel = Effect.fnUntraced(function* (channel: "v3" | "v4") {
        const manifestPath = path.join(dataDirectory, channel, "manifest.json")
        const source = yield* fs.readFileString(manifestPath)
        const manifest = yield* Schema.decodeEffect(
          Schema.fromJsonString(ApiReferenceDatasetManifest),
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
        if (
          revisions !== undefined &&
          manifest.revision !== revisions[channel]
        ) {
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

    const createManifest = Effect.fn("Snapshot.createManifest")(function* (
      input: CreateInput,
    ) {
      const dataDirectory = path.resolve(input.data)
      const output = path.resolve(input.output)
      const { generator, id, v3, v4 } = yield* identity(input)
      const websiteRevision = yield* decodeRevision(
        input.websiteRevision,
        "website-revision",
      )
      const channels = yield* validateDatasets(dataDirectory, { v3, v4 })
      const now = yield* DateTime.now
      yield* fs.writeFileString(
        output,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            snapshotId: id,
            generatedAt: DateTime.formatIso(now),
            websiteRevision,
            generator,
            channels,
          },
          null,
          2,
        )}\n`,
      )
      return id
    })

    const fileDigest = Effect.fn("Snapshot.fileDigest")(function* (
      file: string,
    ) {
      const hash = createHash("sha256")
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

    const mapSnapshotError = <A, R>(
      operation: string,
      effect: Effect.Effect<A, unknown, R>,
    ): Effect.Effect<A, SnapshotError, R> =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause instanceof SnapshotError
            ? cause
            : new SnapshotError({ message: operation, cause }),
        ),
      )

    const id = (input: IdentityInput) =>
      mapSnapshotError(
        "Unable to compute API reference snapshot ID",
        identity(input).pipe(Effect.map((identity) => identity.id)),
      )

    const create = (input: CreateInput) =>
      mapSnapshotError(
        "Unable to create API reference snapshot manifest",
        createManifest(input).pipe(Effect.asVoid),
      )

    const validate = (data: string, manifest: string) =>
      mapSnapshotError(
        "Unable to validate API reference snapshot",
        validateManifest(path.resolve(data), path.resolve(manifest)).pipe(
          Effect.map((value) => value.id),
        ),
      )

    const prepare = (input: PrepareInput) =>
      mapSnapshotError(
        "Unable to prepare API reference snapshot",
        Effect.gen(function* () {
          let v3 = input.v3
          let v4 = input.v4
          let base: string | undefined
          if (input.eventName === "repository_dispatch") {
            if (input.eventRepository !== EffectRepository) {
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
            const previousTag = yield* resolve_(
              input.repository,
              undefined,
              "No published API reference snapshot is available. Run this workflow manually with both released revisions to create the initial snapshot.",
            )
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
                `repos/${EffectRepository}/compare/${prior}...${revision}?per_page=1`,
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
              input.eventChannel === "v3"
                ? revision
                : previous.channels.v3.revision
            v4 =
              input.eventChannel === "v4"
                ? revision
                : previous.channels.v4.revision
          }
          const identity_ = yield* identity({
            v3,
            v4,
            generator: input.generator,
          })
          const tag = `api-reference-${identity_.id}`
          const release = yield* github.releaseState(input.repository, tag)
          return {
            ...identity_,
            tag,
            published:
              release !== undefined &&
              !release.isDraft &&
              !release.isPrerelease,
            base,
          }
        }),
      )

    const package_ = (input: PackageInput) =>
      mapSnapshotError(
        "Unable to package API reference snapshot",
        Effect.gen(function* () {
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
            ...input,
            data,
            generator: identity_.generator,
            output: path.join(output, "manifest.json"),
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
          yield* validateAssets(output, expectedId)
          return identity_.id
        }),
      )

    const publish = (input: PublishInput) =>
      mapSnapshotError(
        "Unable to publish API reference snapshot",
        Effect.gen(function* () {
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
          for (const [channel, identity] of Object.entries(channels)) {
            yield* github.verifyReleaseTag(
              channel,
              identity.release,
              identity.revision,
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
        }),
      )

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
      missing = unpublished,
    ) {
      const found = yield* findActive(repository)
      if (found === undefined) {
        return yield* new SnapshotError({ message: missing })
      }
      return found
    })

    const active = (
      repository: string,
      options?: { readonly allowEmpty?: boolean },
    ) =>
      mapSnapshotError(
        "Unable to read the active API reference snapshot",
        options?.allowEmpty === true
          ? Effect.map(
              findActive(repository),
              (found): Active =>
                found ?? {
                  tag: "",
                  source: "none",
                  websiteRevision: undefined,
                },
            )
          : activeSnapshot(repository),
      )

    // An explicit tag never reads the marker, so archives and rollbacks work
    // even when the marker is missing or unreadable.
    const resolve_ = (
      repository: string,
      requested?: string,
      missing?: string,
    ) =>
      Effect.gen(function* () {
        const tag =
          requested === undefined || requested.length === 0
            ? (yield* activeSnapshot(repository, missing)).tag
            : yield* decode(SnapshotTag, requested, "--tag")
        const release = yield* github.releaseState(repository, tag)
        if (release === undefined || release.isDraft || release.isPrerelease) {
          return yield* new SnapshotError({
            message: `API reference snapshot must be a published, non-prerelease release: ${tag}`,
          })
        }
        return tag
      })

    const resolvePublished = (repository: string, requested?: string) =>
      mapSnapshotError(
        "Unable to resolve API reference snapshot",
        resolve_(repository, requested),
      )

    const recordActive = (input: RecordActiveInput) =>
      mapSnapshotError(
        "Unable to record the active API reference snapshot",
        Effect.gen(function* () {
          const tag = yield* decode(SnapshotTag, input.tag, "--tag")
          const websiteRevision = yield* decodeRevision(
            input.websiteRevision,
            "website-revision",
          )
          yield* resolvePublished(input.repository, tag)
          const directory = yield* fs.makeTempDirectoryScoped({
            prefix: "api-reference-manifest-",
          })
          yield* github.downloadAssets(input.repository, tag, directory, [
            "manifest.json",
          ])
          yield* readPublishedManifest(
            path.join(directory, "manifest.json"),
            tag,
          )
          yield* github.recordActiveSnapshot(input.repository, {
            tag,
            websiteRevision,
          })
          const recorded = yield* github.activeSnapshot(input.repository)
          if (
            recorded?.tag !== tag ||
            recorded.websiteRevision !== websiteRevision
          ) {
            return yield* new SnapshotError({
              message: `Active API reference snapshot reads back as ${recorded?.tag ?? "missing"} after recording ${tag}`,
            })
          }
          return tag
        }).pipe(Effect.scoped),
      )

    const ActionBoolean = Schema.Literals(["", "true", "false"])
    const optionsByMode: Record<Mode, ReadonlyArray<string>> = {
      preview: [],
      production: ["snapshot", "compile"],
      publish: ["v3", "v4"],
      archive: ["snapshot"],
    }

    const plan = (input: PlanInput) =>
      mapSnapshotError(
        "Invalid API reference preparation inputs",
        Effect.gen(function* () {
          const mode = yield* Schema.decodeUnknownEffect(Mode)(input.mode).pipe(
            Effect.mapError(
              (cause) =>
                new SnapshotError({
                  message:
                    "Invalid --mode; expected preview, production, publish or archive",
                  cause,
                }),
            ),
          )
          const supplied = {
            snapshot: input.snapshot,
            v3: input.v3,
            v4: input.v4,
            compile: input.compile,
          }
          for (const [name, value] of Object.entries(supplied)) {
            if (value !== "" && !optionsByMode[mode].includes(name)) {
              return yield* new SnapshotError({
                message: `--${name} does not apply to ${mode} mode`,
              })
            }
          }
          const flag = (value: string, name: string) =>
            Schema.decodeUnknownEffect(ActionBoolean)(value).pipe(
              Effect.map((value) => value === "true"),
              Effect.mapError(
                (cause) =>
                  new SnapshotError({
                    message: `Invalid --${name}; expected true or false`,
                    cause,
                  }),
              ),
            )
          const snapshot =
            input.snapshot === ""
              ? ""
              : yield* decode(SnapshotTag, input.snapshot, "--snapshot")
          if (mode === "archive" && snapshot === "") {
            return yield* new SnapshotError({
              message: "Archive mode requires an exact --snapshot tag",
            })
          }
          const refs =
            mode === "publish"
              ? {
                  v3: yield* decodeRevision(input.v3, "v3"),
                  v4: yield* decodeRevision(input.v4, "v4"),
                }
              : mode === "preview"
                ? { v3: "v3", v4: "main" }
                : { v3: "", v4: "" }
          const generate = mode === "preview" || mode === "publish"
          const compile =
            mode === "production"
              ? yield* flag(input.compile, "compile")
              : mode !== "publish"
          return {
            mode,
            snapshot,
            restore: mode !== "publish",
            generate,
            v3Ref: refs.v3,
            v4Ref: refs.v4,
            compile,
            generator: generate ? yield* generatorDigest() : undefined,
            compiler: compile
              ? yield* sourceDigest(Digest.compiler, "compiler")
              : undefined,
          }
        }),
      )

    const restore = (input: RestoreInput) =>
      mapSnapshotError(
        "Unable to restore API reference snapshot",
        Effect.gen(function* () {
          const tag = yield* resolvePublished(input.repository, input.tag)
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
            return { restored: false, tag, generator: manifest.generator }
          }
          yield* github.downloadAssets(input.repository, tag, assets, [
            "api-reference.tar.gz",
            "api-reference.sha256",
          ])
          // Verify in a staging directory beside the target, then swap it in.
          const staging = yield* stageBeside(input.data, snapshotEntries)
          yield* extractAssets(assets, manifest.snapshotId, staging)
          yield* swapDirectory(
            path.join(staging, "api-reference"),
            input.data,
            snapshotEntries,
          )
          return { restored: true, tag, generator: manifest.generator }
        }).pipe(
          Effect.scoped,
          Effect.catchTag("ReplaceError", (cause) =>
            Effect.fail(new SnapshotError({ message: cause.message, cause })),
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      )

    const describe = (input: DescribeInput) =>
      mapSnapshotError(
        "Unable to identify API reference data",
        Effect.gen(function* () {
          const v3 = input.v3 ?? ""
          const v4 = input.v4 ?? ""
          if ((v3 === "") !== (v4 === "")) {
            return yield* new SnapshotError({
              message: "Expected revisions require both --v3 and --v4",
            })
          }
          const revisions =
            v3 === ""
              ? undefined
              : {
                  v3: yield* decodeRevision(v3, "v3"),
                  v4: yield* decodeRevision(v4, "v4"),
                }
          const generator = yield* generatorDigest(input.generator)
          const channels = yield* validateDatasets(
            path.resolve(input.data),
            revisions,
          )
          const id = snapshotId(
            generator,
            channels.v3.revision,
            channels.v4.revision,
          )
          const tag =
            input.tag === undefined || input.tag.length === 0
              ? undefined
              : yield* decode(SnapshotTag, input.tag, "--tag")
          if (tag !== undefined && tag !== `api-reference-${id}`) {
            return yield* new SnapshotError({
              message: `API reference data does not match snapshot ${tag}: computed api-reference-${id}`,
            })
          }
          return {
            source: tag === undefined ? "generated" : "snapshot",
            tag,
            id,
            generator,
            channels,
            cacheIdentity: tag ?? "generated",
          } satisfies Description
        }),
      )

    return {
      active,
      create,
      describe,
      id,
      package: package_,
      plan,
      prepare,
      publish,
      recordActive,
      resolve: resolvePublished,
      restore,
      validate,
    }
  }),
}) {}

export const layer = Layer.effect(Snapshot, Snapshot.make).pipe(
  Layer.provide(Layer.merge(layerGitHub, layerCommandRunner)),
)
