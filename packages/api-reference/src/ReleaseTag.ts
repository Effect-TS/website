import {
  EffectRepository,
  Release,
  channelOf,
} from "@website/domain/ApiReference"
import { GitRevision } from "@website/domain/ApiReferenceSnapshot"
import { Effect, Schema } from "effect"
import type { CommandRunner } from "./Process.ts"

export class InvalidReleaseTag extends Schema.TaggedError<InvalidReleaseTag>()(
  "InvalidReleaseTag",
  {
    channel: Schema.String,
    release: Schema.optional(Schema.String),
    revision: GitRevision,
    actual: Schema.optional(Schema.String),
  },
) {}

// Fetch the exact refs only. Annotated tags have both an object ID and a
// peeled commit ID. Only the commit may identify the snapshot.
export const verifyReleaseTag = Effect.fn("Release.verifyTag")(function* (
  run: CommandRunner["Service"]["run"],
  channel: string,
  release: string | undefined,
  revision: GitRevision,
) {
  if (
    !release ||
    !Schema.is(Release)(release) ||
    channelOf(release) !== channel
  ) {
    return yield* new InvalidReleaseTag({ channel, release, revision })
  }
  const tag = "refs/tags/effect@" + release
  const peeled = tag + "^{}"
  const refs = yield* run("git", [
    "ls-remote",
    "--tags",
    `https://github.com/${EffectRepository}.git`,
    tag,
    peeled,
  ])
  const targets = new Map(
    refs
      .trim()
      .split("\n")
      .map((line) => {
        const [sha, name] = line.trim().split("\t")
        return [name, sha] as const
      }),
  )
  const actual = targets.get(peeled) ?? targets.get(tag)
  if (actual !== revision)
    return yield* new InvalidReleaseTag({ channel, release, revision, actual })
})
