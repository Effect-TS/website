import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Domain from "@website/domain/ApiReference"
import * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Process from "./Process.ts"

export class InvalidReleaseTag extends Schema.TaggedError<
  InvalidReleaseTag,
  { readonly brand: unique symbol }
>()("InvalidReleaseTag", {
  channel: Schema.String,
  release: Schema.optional(Schema.String),
  revision: Snapshot.GitRevision,
  actual: Schema.optional(Schema.String),
}) {}

/** Annotated tags point to a tag object. Only the peeled commit identifies the snapshot. */
export function tagCommit(output: string, tag: string) {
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

/** Check the exact Effect tag before publishing a snapshot or render. */
export const verifyReleaseTag = Effect.fn("Release.verifyTag")(function* (
  channel: string,
  release: string | undefined,
  revision: Snapshot.GitRevision,
) {
  if (!release || !ReleaseVersion.belongsTo(channel, release)) {
    return yield* new InvalidReleaseTag({ channel, release, revision })
  }
  const runner = yield* Process.CommandRunner
  const tag = "refs/tags/effect@" + release
  const refs = yield* runner.run("git", [
    "ls-remote",
    "--tags",
    `https://github.com/${Domain.EffectRepository}.git`,
    tag,
    tag + "^{}",
  ])
  const actual = tagCommit(refs, tag)
  if (actual !== revision) {
    return yield* new InvalidReleaseTag({ channel, release, revision, actual })
  }
})
