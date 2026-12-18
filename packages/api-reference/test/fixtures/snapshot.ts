import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as ApiReferenceSnapshot from "@website/domain/ApiReferenceSnapshot"
import * as Effect from "effect/Effect"
import * as GitHub from "../../src/GitHub.ts"
import * as Process from "../../src/Process.ts"
import * as Snapshot from "../../src/Snapshot.ts"
import { type FakeEnvironment, fakeGh, fakeGit } from "./fake-gh.ts"

export const v3 = ApiReferenceSnapshot.GitRevision.make("a".repeat(40))
export const v4 = ApiReferenceSnapshot.GitRevision.make("b".repeat(40))
export const nextV3 = ApiReferenceSnapshot.GitRevision.make("e".repeat(40))
export const nextV4 = ApiReferenceSnapshot.GitRevision.make("f".repeat(40))
export const generator = "c".repeat(40)
export const websiteRevision = ApiReferenceSnapshot.GitRevision.make(
  "d".repeat(40),
)
export const repository = "effect-ts/website"
export const published = JSON.stringify({ isDraft: false, isPrerelease: false })

export const snapshotIdFor = (
  v3Revision: string = v3,
  v4Revision: string = v4,
  generatorDigest: string = generator,
) =>
  Snapshot.snapshotId(
    generatorDigest,
    ApiReferenceSnapshot.GitRevision.make(v3Revision),
    ApiReferenceSnapshot.GitRevision.make(v4Revision),
  )

/** Peeled Effect release tags that `git ls-remote` reports. */
export const releaseTags: Readonly<Record<string, string>> = {
  "refs/tags/effect@3.1.0": v3,
  "refs/tags/effect@4.1.0": v4,
}

export const releaseItem = (
  tag_name: string,
  published_at: unknown,
  flags: object = {},
) => ({
  draft: false,
  prerelease: false,
  published_at,
  tag_name,
  ...flags,
})

export function writeDataset(
  directory: string,
  channel: "v3" | "v4",
  revision: string,
) {
  const channelDirectory = join(directory, channel)
  mkdirSync(channelDirectory, { recursive: true })
  writeFileSync(
    join(channelDirectory, "manifest.json"),
    JSON.stringify({
      datasetSchemaVersion: 1,
      channel,
      revision,
      typedocSchemaVersion: "2.0",
      typedocVersion: "0.28.20",
      packages: [
        {
          name: "effect",
          version: channel.slice(1) + ".1.0",
          manifest: "effect/manifest.json",
        },
      ],
    }),
  )
}

/** A published snapshot manifest, as a release would carry it. */
export const publishedManifest = (
  snapshotId: string,
  v3Revision: string,
  options: {
    readonly v4?: string
    readonly releases?: {
      readonly v3?: string | undefined
      readonly v4?: string | undefined
    }
  } = {},
) =>
  JSON.stringify({
    schemaVersion: 1,
    snapshotId,
    generatedAt: "2026-08-21T00:00:00.000Z",
    websiteRevision,
    generator,
    channels: {
      v3: { revision: v3Revision, release: options.releases?.v3 },
      v4: { revision: options.v4 ?? v4, release: options.releases?.v4 },
    },
  })

/** Parse `key=value` step outputs. */
export function outputs(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .trimEnd()
      .split("\n")
      .map((line) => {
        const index = line.indexOf("=")
        return [line.slice(0, index), line.slice(index + 1)]
      }),
  )
}

/**
 * Run `gh` and `git` against the fakes and every other command, such as
 * `tar`, for real.
 */
export const fakeRunner = Effect.fnUntraced(function* (env: FakeEnvironment) {
  const real = yield* Process.CommandRunner.make
  const execute: Process.CommandRunner["Service"]["execute"] = (
    command,
    arguments_,
    options = {},
  ) =>
    command === "gh"
      ? Effect.sync(() => fakeGh(arguments_, () => options.input ?? "", env))
      : command === "git"
        ? Effect.sync(() => fakeGit(arguments_, releaseTags))
        : real.execute(command, arguments_, options)
  const run: Process.CommandRunner["Service"]["run"] = (
    command,
    arguments_,
    options,
  ) =>
    command === "gh" || command === "git"
      ? Effect.flatMap(execute(command, arguments_, options), (result) =>
          result.exitCode === 0
            ? Effect.succeed(result.stdout)
            : Effect.fail(
                new Process.ProcessError({
                  command: [command, ...arguments_].join(" "),
                  exitCode: result.exitCode,
                  stderr: result.stderr,
                }),
              ),
        )
      : real.run(command, arguments_, options)
  return Process.CommandRunner.of({ execute, run, inherit: real.inherit })
})

/** The Snapshot service as the CLI builds it, with the fake `gh` and `git`. */
export const makeSnapshot = Effect.fnUntraced(function* (env: FakeEnvironment) {
  const runner = yield* fakeRunner(env)
  const github = yield* GitHub.GitHub.make.pipe(
    Effect.provideService(Process.CommandRunner, runner),
  )
  return yield* Snapshot.Snapshot.make.pipe(
    Effect.provideService(Process.CommandRunner, runner),
    Effect.provideService(GitHub.GitHub, github),
  )
})
