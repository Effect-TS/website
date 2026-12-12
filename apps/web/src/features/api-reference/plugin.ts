import { loadApiReferenceDataset } from "@website/api-reference/ApiReferenceDataset"
import { releaseEntries } from "@website/api-reference/Release"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"
import { Config, Effect, FileSystem, Layer, Option, Schema } from "effect"
import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  CommandRunner,
  layer as layerCommandRunner,
} from "@website/api-reference/Process"
import { Digest, layerLocal } from "@website/api-reference/Artifacts"
import { loadDataset } from "@website/api-reference/Dataset"

const base = fileURLToPath(new URL("../../../.data/", import.meta.url))
const data = join(base, "api-reference")
const cli = fileURLToPath(
  new URL("../../../../../packages/api-reference/src/cli.ts", import.meta.url),
)

// Run the adapter in a separate process so TypeDoc and its heap never enter
// the renderer. CI can supply a verified dataset without the raw snapshot.
const decodeStats = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ dataset: Digest })),
)
const services = layerCommandRunner.pipe(Layer.provideMerge(NodeServices.layer))
const load = Effect.fn("ApiReferencePlugin.load")(function* (release?: string) {
  const directory = yield* Config.String("API_REFERENCE_STORE").pipe(
    Config.withDefault(join(base, "api-compiled")),
  )
  const configured = yield* Config.option(
    Config.String("API_REFERENCE_DATASET").pipe(
      Config.orElse(() => Config.String("API_REFERENCE_CURRENT_DATASET")),
    ),
  )
  const fs = yield* FileSystem.FileSystem
  if (Option.isNone(configured) && !(yield* fs.exists(data)))
    return { directory, entries: [], release }
  const id = yield* Option.match(configured, {
    onSome: Effect.succeed,
    onNone: () =>
      Effect.gen(function* () {
        const runner = yield* CommandRunner
        const stdout = yield* runner.run(process.execPath, [
          cli,
          "compile",
          "--data",
          data,
          "--output",
          directory,
        ])
        const stats = yield* decodeStats(stdout)
        yield* Effect.logInfo("Compiled API reference", stdout.trim())
        return stats.dataset
      }),
  })
  const manifest = yield* loadDataset(id).pipe(
    Effect.provide(layerLocal(directory)),
  )
  const entries = release
    ? yield* releaseEntries(manifest.entries, release)
    : manifest.entries
  return { directory, entries, release }
})

export function apiReferencePlugin(release?: string, metadataOnly = false) {
  const dataset = Effect.runSync(
    Effect.cached(load(release).pipe(Effect.provide(services))),
  )
  const entries = Effect.map(dataset, ({ entries }) => entries)
  // The Worker build needs only the raw module names for voting and social cards.
  const metadata = Effect.runSync(
    Effect.cached(
      Effect.gen(function* () {
        if (metadataOnly)
          return yield* loadApiReferenceDataset(data).pipe(
            Effect.provide(NodeServices.layer),
          )
        return yield* entries
      }),
    ),
  )
  const plugin: Plugin = {
    name: "api-reference",
    resolveId(id) {
      if (id === "virtual:api-vote-modules" || id === "virtual:api-dataset")
        return "\0" + id
      return undefined
    },
    async load(id) {
      if (id === "\0virtual:api-vote-modules") {
        const modules = (await Effect.runPromise(metadata))
          .filter((e) => e.data.version === "v4")
          .map(({ data: { modulePath, packageName, packageSlug } }) => ({
            modulePath,
            packageName,
            packageSlug,
          }))
        return "export default " + JSON.stringify(modules)
      }
      if (id === "\0virtual:api-dataset") {
        return (
          "export default " + JSON.stringify(await Effect.runPromise(dataset))
        )
      }
      return undefined
    },
  }
  return { plugin, entries, metadata: () => Effect.runPromise(metadata) }
}
