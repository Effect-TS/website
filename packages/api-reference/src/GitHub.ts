import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Domain from "@website/domain/ApiReference"
import * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Process from "./Process.ts"

export class GitHub extends Context.Service<
  GitHub,
  {
    /** Check the peeled Effect release tag before publishing a snapshot or render. */
    readonly verifyReleaseTag: (
      channel: string,
      release: string | undefined,
      revision: Snapshot.GitRevision,
    ) => Effect.Effect<void, GitHubError | InvalidReleaseTag>

    /** Select the most recently published stable API snapshot across every page of releases. */
    readonly latestPublishedSnapshot: (
      repository: string,
    ) => Effect.Effect<string | undefined, GitHubError>

    /**
     * Read the newest active snapshot marker. Return undefined only when no
     * marker exists; a malformed newest marker fails rather than falling back.
     */
    readonly activeSnapshot: (
      repository: string,
    ) => Effect.Effect<ActiveSnapshot | undefined, GitHubError>

    /**
     * Read the newest active snapshot marker and the newest older marker that
     * names a different snapshot, which production served before it. Every
     * marker from the newest down to that one must be well formed. Return
     * undefined only when no marker exists.
     */
    readonly activeSnapshotChange: (
      repository: string,
    ) => Effect.Effect<ActiveSnapshotChange | undefined, GitHubError>

    /**
     * Whether any well-formed marker, newest or older, names this snapshot at
     * this website revision. Malformed markers are skipped.
     */
    readonly hasActiveMarker: (
      repository: string,
      active: ActiveSnapshot,
    ) => Effect.Effect<boolean, GitHubError>

    /** Record the snapshot a verified production deployment serves and verify the created marker. */
    readonly recordActiveSnapshot: (
      repository: string,
      active: ActiveSnapshot,
    ) => Effect.Effect<ActiveSnapshot, GitHubError>

    /** Download only the named release assets, so callers can inspect the manifest before the archive. */
    readonly downloadAssets: (
      repository: string,
      tag: string,
      directory: string,
      assets: ReadonlyArray<string>,
    ) => Effect.Effect<void, GitHubError>

    /** Return undefined only when GitHub confirms that the release is missing. */
    readonly releaseState: (
      repository: string,
      tag: string,
    ) => Effect.Effect<ReleaseState | undefined, GitHubError>

    /** Delete a release and its tag when a previous publication left a draft. */
    readonly deleteRelease: (
      repository: string,
      tag: string,
    ) => Effect.Effect<void, GitHubError>

    /** Upload the archive, checksum, and manifest to a draft before publishing it. */
    readonly publishRelease: (
      options: PublishReleaseOptions,
    ) => Effect.Effect<void, GitHubError>
  }
>()("@website/api-reference/GitHub", {
  make: Effect.gen(function* () {
    const process = yield* Process.CommandRunner
    const decodeState = Schema.decodeEffect(Schema.fromJsonString(ReleaseState))
    // --slurp wraps every page in one array, so a malformed page fails the
    // whole read instead of being skipped.
    const decodeReleasePages = Schema.decodeEffect(
      Schema.fromJsonString(Schema.Array(Schema.Array(Release))),
    )
    const decodeDeploymentPages = Schema.decodeEffect(
      Schema.fromJsonString(Schema.Array(Schema.Array(Deployment))),
    )
    const decodeCreated = Schema.decodeEffect(
      Schema.fromJsonString(ActiveMarker),
    )
    const decodeMarker = Schema.decodeUnknownEffect(ActiveMarker)

    const mapError = <A>(effect: Effect.Effect<A, unknown>, message: string) =>
      effect.pipe(
        Effect.mapError((cause) => new GitHubError({ message, cause })),
      )

    const verifyReleaseTag = Effect.fn("GitHub.verifyReleaseTag")(function* (
      channel: string,
      release: string | undefined,
      revision: Snapshot.GitRevision,
    ) {
      if (!release || !ReleaseVersion.belongsTo(channel, release)) {
        return yield* new InvalidReleaseTag({ channel, release, revision })
      }
      const tag = "refs/tags/effect@" + release
      const refs = yield* mapError(
        process.run("git", [
          "ls-remote",
          "--tags",
          `https://github.com/${Domain.EffectRepository}.git`,
          tag,
          tag + "^{}",
        ]),
        `Unable to verify Effect release ${release}`,
      )
      const actual = tagCommit(refs, tag)
      if (actual !== revision) {
        return yield* new InvalidReleaseTag({
          channel,
          release,
          revision,
          actual,
        })
      }
    })

    const latestPublishedSnapshot = Effect.fn("GitHub.latestPublishedSnapshot")(
      function* (repository: string) {
        const output = yield* mapError(
          process.run("gh", [
            "api",
            "--paginate",
            "--slurp",
            `repos/${repository}/releases?per_page=100`,
          ]),
          `Unable to list releases for ${repository}`,
        )
        // An older eligible snapshot can sit past the first page, so every
        // page is read and validated before choosing.
        const releases = (yield* decodeReleasePages(output).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubError({
                message: `GitHub returned an invalid release list for ${repository}`,
                cause,
              }),
          ),
        )).flat()
        return releases
          .filter(
            (
              release,
            ): release is typeof release & { readonly published_at: string } =>
              !release.draft &&
              !release.prerelease &&
              release.published_at !== null &&
              snapshotTagPattern.test(release.tag_name),
          )
          .sort((left, right) =>
            left.published_at.localeCompare(right.published_at),
          )
          .at(-1)?.tag_name
      },
    )

    /** Every marker, newest first, still undecoded. */
    const listMarkers = Effect.fnUntraced(function* (repository: string) {
      const output = yield* mapError(
        process.run("gh", [
          "api",
          "--paginate",
          "--slurp",
          `repos/${repository}/deployments?task=${ActiveTask}&environment=${ActiveEnvironment}&per_page=100`,
        ]),
        `Unable to read the active API reference snapshot for ${repository}`,
      )
      // Deployment IDs increase, so the newest marker does not depend on the
      // order GitHub lists them in, which it does not document. Every page is
      // read; only the markers a caller uses must be well formed.
      const deployments = (yield* decodeDeploymentPages(output).pipe(
        Effect.mapError(invalidMarker(repository)),
      )).flat()
      return deployments.toSorted((left, right) => right.id - left.id)
    })

    const invalidMarker = (repository: string) => (cause: unknown) =>
      new GitHubError({
        message: `GitHub returned an invalid active API reference snapshot marker for ${repository}`,
        cause,
      })

    const toActive = Effect.fnUntraced(function* (
      repository: string,
      deployment: unknown,
    ) {
      const marker = yield* decodeMarker(deployment).pipe(
        Effect.mapError(invalidMarker(repository)),
      )
      if (marker.sha !== marker.payload.websiteRevision) {
        return yield* new GitHubError({
          message: `Active API reference snapshot marker ${String(marker.id)} does not match its website revision`,
        })
      }
      return {
        tag: marker.payload.tag,
        websiteRevision: marker.sha,
      } satisfies ActiveSnapshot
    })

    const activeSnapshot = Effect.fn("GitHub.activeSnapshot")(function* (
      repository: string,
    ) {
      const [newest] = yield* listMarkers(repository)
      return newest === undefined
        ? undefined
        : yield* toActive(repository, newest)
    })

    const activeSnapshotChange = Effect.fn("GitHub.activeSnapshotChange")(
      function* (repository: string) {
        const [newest, ...older] = yield* listMarkers(repository)
        if (newest === undefined) {
          return undefined
        }
        const current = yield* toActive(repository, newest)
        // A rerun that records the same snapshot again adds a marker but
        // changes nothing production serves, so it is skipped.
        for (const deployment of older) {
          const marker = yield* toActive(repository, deployment)
          if (marker.tag !== current.tag) {
            return { current, previous: marker } satisfies ActiveSnapshotChange
          }
        }
        return { current, previous: undefined } satisfies ActiveSnapshotChange
      },
    )

    const hasActiveMarker = Effect.fn("GitHub.hasActiveMarker")(function* (
      repository: string,
      active: ActiveSnapshot,
    ) {
      for (const deployment of yield* listMarkers(repository)) {
        const marker = yield* Effect.option(toActive(repository, deployment))
        if (
          Option.isSome(marker) &&
          marker.value.tag === active.tag &&
          marker.value.websiteRevision === active.websiteRevision
        ) {
          return true
        }
      }
      return false
    })

    const recordActiveSnapshot = Effect.fn("GitHub.recordActiveSnapshot")(
      function* (repository: string, active: ActiveSnapshot) {
        // Without auto_merge and required_contexts, GitHub neither merges into
        // the ref nor waits for commit statuses. Only the website revision moves.
        const body = JSON.stringify({
          ref: active.websiteRevision,
          task: ActiveTask,
          environment: ActiveEnvironment,
          auto_merge: false,
          required_contexts: [],
          description: `API reference ${active.tag}`,
          payload: {
            schemaVersion: 1,
            tag: active.tag,
            websiteRevision: active.websiteRevision,
          },
        })
        const output = yield* mapError(
          process.run(
            "gh",
            [
              "api",
              "--method",
              "POST",
              `repos/${repository}/deployments`,
              "--input",
              "-",
            ],
            { input: body },
          ),
          `Unable to record active API reference snapshot ${active.tag}`,
        )
        const created = yield* decodeCreated(output).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubError({
                message: `GitHub returned an invalid deployment after recording active API reference snapshot ${active.tag}`,
                cause,
              }),
          ),
        )
        if (
          created.payload.tag !== active.tag ||
          created.sha !== active.websiteRevision ||
          created.payload.websiteRevision !== active.websiteRevision
        ) {
          return yield* new GitHubError({
            message: `GitHub returned a deployment that does not match active API reference snapshot ${active.tag}`,
          })
        }
        // The marker is only created after a verified deployment, so it is
        // already the record. A success status just keeps it from looking
        // pending. auto_inactive stays off, so the deployments Actions
        // records in the same environment keep their state.
        yield* process
          .run(
            "gh",
            [
              "api",
              "--method",
              "POST",
              `repos/${repository}/deployments/${String(created.id)}/statuses`,
              "--input",
              "-",
            ],
            {
              input: JSON.stringify({
                state: "success",
                auto_inactive: false,
                description: `API reference ${active.tag}`,
              }),
            },
          )
          .pipe(
            Effect.catch((cause) =>
              Console.error(
                `Warning: recorded active API reference snapshot marker ${String(created.id)} for ${active.tag}, but could not mark it successful. It still counts as active. ${cause.stderr.trim()}`,
              ),
            ),
          )
        return { tag: created.payload.tag, websiteRevision: created.sha }
      },
    )

    const downloadAssets = Effect.fn("GitHub.downloadAssets")(function* (
      repository: string,
      tag: string,
      directory: string,
      assets: ReadonlyArray<string>,
    ) {
      yield* mapError(
        process.run("gh", [
          "release",
          "download",
          tag,
          "--repo",
          repository,
          "--dir",
          directory,
          ...assets.flatMap((asset) => ["--pattern", asset]),
        ]),
        `Unable to download ${assets.join(", ")} from ${tag}`,
      )
    })

    const releaseState = Effect.fn("GitHub.releaseState")(function* (
      repository: string,
      tag: string,
    ) {
      yield* mapError(
        process.run("gh", [
          "repo",
          "view",
          repository,
          "--json",
          "nameWithOwner",
        ]),
        `Unable to access GitHub repository ${repository}`,
      )
      const result = yield* mapError(
        process.execute("gh", [
          "release",
          "view",
          tag,
          "--repo",
          repository,
          "--json",
          "isDraft,isPrerelease",
        ]),
        `Unable to inspect API reference release ${tag}`,
      )
      if (result.exitCode !== 0) {
        if (result.stderr.trim().toLowerCase() === "release not found") {
          return undefined
        }
        return yield* new GitHubError({
          message: `Unable to inspect API reference release ${tag}: ${result.stderr.trim() || `exit status ${String(result.exitCode)}`}`,
        })
      }
      return yield* decodeState(result.stdout).pipe(
        Effect.mapError(
          (cause) =>
            new GitHubError({
              message: `GitHub returned invalid release state for ${tag}`,
              cause,
            }),
        ),
      )
    })

    const deleteRelease = Effect.fn("GitHub.deleteRelease")(function* (
      repository: string,
      tag: string,
    ) {
      yield* mapError(
        process.run("gh", [
          "release",
          "delete",
          tag,
          "--repo",
          repository,
          "--yes",
          "--cleanup-tag",
        ]),
        `Unable to delete draft API reference release ${tag}`,
      )
    })

    const publishRelease = Effect.fn("GitHub.publishRelease")(function* (
      options: PublishReleaseOptions,
    ) {
      const { assets, id, repository, tag, v3, v4 } = options
      yield* mapError(
        process.run("gh", [
          "release",
          "create",
          tag,
          "--repo",
          repository,
          "--draft",
          "--latest=false",
          "--title",
          `API reference snapshot ${id}`,
          "--notes",
          `Effect v3: ${v3}\nEffect v4: ${v4}`,
        ]),
        `Unable to create API reference release ${tag}`,
      )
      yield* mapError(
        process.run("gh", [
          "release",
          "upload",
          tag,
          `${assets}/api-reference.tar.gz`,
          `${assets}/api-reference.sha256`,
          `${assets}/manifest.json`,
          "--repo",
          repository,
        ]),
        `Unable to upload API reference release ${tag}`,
      )
      yield* mapError(
        process.run("gh", [
          "release",
          "edit",
          tag,
          "--repo",
          repository,
          "--draft=false",
        ]),
        `Unable to publish API reference release ${tag}`,
      )
    })

    return {
      activeSnapshot,
      activeSnapshotChange,
      hasActiveMarker,
      deleteRelease,
      downloadAssets,
      latestPublishedSnapshot,
      publishRelease,
      recordActiveSnapshot,
      releaseState,
      verifyReleaseTag,
    }
  }),
}) {}

const snapshotTagPattern = /^api-reference-[a-f0-9]{64}$/

/**
 * Deployment task and environment that identify active snapshot markers.
 * Production already exists, so recording a marker creates no environment,
 * and the task keeps markers apart from the deployments Actions records.
 */
export const ActiveTask = "api-reference-active"
export const ActiveEnvironment = "Production"

export interface ActiveSnapshot {
  readonly tag: string
  readonly websiteRevision: Snapshot.GitRevision
}

export interface ActiveSnapshotChange {
  readonly current: ActiveSnapshot
  /** Undefined when every marker names the current snapshot. */
  readonly previous: ActiveSnapshot | undefined
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))

const Deployment = Schema.StructWithRest(Schema.Struct({ id: PositiveInt }), [
  Schema.Record(Schema.String, Schema.Unknown),
])

const ActiveMarker = Schema.Struct({
  id: PositiveInt,
  sha: Snapshot.GitRevision,
  task: Schema.Literal(ActiveTask),
  environment: Schema.Literal(ActiveEnvironment),
  payload: Schema.Struct({
    schemaVersion: Schema.Literal(1),
    tag: Schema.String.check(Schema.isPattern(snapshotTagPattern)),
    websiteRevision: Snapshot.GitRevision,
  }),
})

const Release = Schema.Struct({
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  published_at: Schema.NullOr(Schema.String),
  tag_name: Schema.String,
})

const ReleaseState = Schema.Struct({
  isDraft: Schema.Boolean,
  isPrerelease: Schema.Boolean,
})

export type ReleaseState = typeof ReleaseState.Type

export class GitHubError extends Data.TaggedError("GitHubError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export class InvalidReleaseTag extends Schema.TaggedError<
  InvalidReleaseTag,
  { readonly brand: unique symbol }
>()("InvalidReleaseTag", {
  channel: Schema.String,
  release: Schema.optional(Schema.String),
  revision: Snapshot.GitRevision,
  actual: Schema.optional(Schema.String),
}) {}

export interface PublishReleaseOptions {
  readonly repository: string
  readonly tag: string
  readonly id: string
  readonly v3: string
  readonly v4: string
  readonly assets: string
}

export const layer = Layer.effect(GitHub, GitHub.make).pipe(
  Layer.provide(Process.layer),
)

/** Annotated tags point to a tag object. Only the peeled commit identifies the snapshot. */
function tagCommit(output: string, tag: string) {
  let direct: string | undefined
  for (const line of output.trim().split(/\r?\n/)) {
    const [sha, ref] = line.split("\t")
    if (ref === tag + "^{}") {
      return sha
    }
    if (ref === tag) {
      direct = sha
    }
  }
  return direct
}
