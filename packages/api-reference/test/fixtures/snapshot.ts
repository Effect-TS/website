import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { GitHub } from "../../src/GitHub.ts"
import { CommandRunner, ProcessError } from "../../src/Process.ts"
import { Snapshot } from "../../src/Snapshot.ts"
import { type FakeEnvironment, fakeGh, fakeGit } from "./fake-gh.ts"

export const v3 = "a".repeat(40)
export const v4 = "b".repeat(40)
export const nextV3 = "e".repeat(40)
export const generator = "c".repeat(40)
export const websiteRevision = "d".repeat(40)
export const repository = "effect-ts/website"
export const published = JSON.stringify({ isDraft: false, isPrerelease: false })

/** Peeled Effect release tags that `git ls-remote` reports. */
export const releaseTags: Readonly<Record<string, string>> = {
  "refs/tags/effect@3.1.0": v3,
  "refs/tags/effect@4.1.0": v4,
}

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
export const publishedManifest = (snapshotId: string, v3Revision: string) =>
  JSON.stringify({
    schemaVersion: 1,
    snapshotId,
    generatedAt: "2026-08-21T00:00:00.000Z",
    websiteRevision,
    generator,
    channels: { v3: { revision: v3Revision }, v4: { revision: v4 } },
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
  const real = yield* CommandRunner.make
  const execute: CommandRunner["Service"]["execute"] = (
    command,
    arguments_,
    options = {},
  ) => {
    if (command === "gh") {
      return Effect.sync(() =>
        fakeGh(arguments_, () => options.input ?? "", env),
      )
    }
    if (command === "git") {
      return Effect.sync(() => fakeGit(arguments_, releaseTags))
    }
    return real.execute(command, arguments_, options)
  }
  const run: CommandRunner["Service"]["run"] = (command, arguments_, options) =>
    command === "gh" || command === "git"
      ? Effect.flatMap(execute(command, arguments_, options), (result) =>
          result.exitCode === 0
            ? Effect.succeed(result.stdout)
            : Effect.fail(
                new ProcessError({
                  command: [command, ...arguments_].join(" "),
                  exitCode: result.exitCode,
                  stderr: result.stderr,
                }),
              ),
        )
      : real.run(command, arguments_, options)
  return CommandRunner.of({ execute, run, inherit: real.inherit })
})

/** The Snapshot service as the CLI builds it, with the fake `gh` and `git`. */
export const makeSnapshot = Effect.fnUntraced(function* (env: FakeEnvironment) {
  const runner = yield* fakeRunner(env)
  const github = yield* GitHub.make.pipe(
    Effect.provideService(CommandRunner, runner),
  )
  return yield* Snapshot.make.pipe(
    Effect.provideService(CommandRunner, runner),
    Effect.provideService(GitHub, github),
  )
})
