import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Domain from "@website/domain/ApiReference"
import * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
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

    /** Select the most recently published stable API snapshot from the releases returned by GitHub. */
    readonly latestPublishedSnapshot: (
      repository: string,
    ) => Effect.Effect<string | undefined, GitHubError>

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
    const decodeReleases = Schema.decodeEffect(
      Schema.fromJsonString(Schema.Array(Release)),
    )
    const decodeState = Schema.decodeEffect(Schema.fromJsonString(ReleaseState))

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
            `repos/${repository}/releases?per_page=100`,
          ]),
          `Unable to list releases for ${repository}`,
        )
        const releases = yield* decodeReleases(output).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubError({
                message: `GitHub returned an invalid release list for ${repository}`,
                cause,
              }),
          ),
        )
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
      deleteRelease,
      downloadAssets,
      latestPublishedSnapshot,
      publishRelease,
      releaseState,
      verifyReleaseTag,
    }
  }),
}) {}

const snapshotTagPattern = /^api-reference-[a-f0-9]{64}$/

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
