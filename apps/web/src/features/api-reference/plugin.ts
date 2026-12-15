import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Artifacts from "@website/api-reference/Artifacts"
import * as Dataset from "@website/api-reference/Dataset"
import * as Digest from "@website/api-reference/Digest"
import * as Process from "@website/api-reference/Process"
import * as Reflection from "@website/api-reference/Reflection"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Path from "node:path"
import * as Url from "node:url"
import type * as Vite from "vite"

const base = Url.fileURLToPath(new URL("../../../.data/", import.meta.url))
const data = Path.join(base, "api-reference")
const cli = Url.fileURLToPath(
  new URL("../../../../../packages/api-reference/src/cli.ts", import.meta.url),
)
const voteModule = "virtual:api-vote-modules"
const datasetModule = "virtual:api-dataset"
const services = Process.layer.pipe(Layer.provideMerge(NodeServices.layer))
const layerReflection = Reflection.layer.pipe(Layer.provide(NodeServices.layer))

// Keep TypeDoc and its heap in a separate process when local builds need compilation.
const compileLocal = Effect.fn("ApiReferencePlugin.compileLocal")(function* (
  directory: string,
) {
  const runner = yield* Process.CommandRunner
  const stdout = yield* runner.run(process.execPath, [
    cli,
    "compile",
    "--data",
    data,
    "--output",
    directory,
  ])
  const stats = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Struct({ dataset: Digest.DatasetId })),
  )(stdout)
  yield* Effect.logInfo("Compiled API reference", stdout.trim())
  return stats.dataset
})

const load = Effect.fn("ApiReferencePlugin.load")(function* (release?: string) {
  const directory = yield* Config.String("API_REFERENCE_STORE").pipe(
    Config.withDefault(Path.join(base, "api-compiled")),
  )
  const configured = yield* Config.option(
    Config.String("API_REFERENCE_DATASET").pipe(
      Config.orElse(() => Config.String("API_REFERENCE_CURRENT_DATASET")),
    ),
  )
  const fs = yield* FileSystem.FileSystem
  if (Option.isNone(configured) && !(yield* fs.exists(data))) {
    return { directory, channels: {}, release }
  }
  const id = Option.isSome(configured)
    ? configured.value
    : yield* compileLocal(directory)
  const manifest = yield* Dataset.Dataset.use((dataset) =>
    dataset.load(id),
  ).pipe(
    Effect.provide(
      Dataset.layer.pipe(Layer.provide(Artifacts.layerLocal(directory))),
    ),
  )
  const channels = release
    ? yield* Dataset.releaseChannels(manifest, release)
    : manifest.channels
  return { directory, channels, release }
})

function virtualModule(value: unknown) {
  return "export default " + JSON.stringify(value)
}

/** Share one lazy dataset per build. A remote Worker build only needs raw metadata. */
export function apiReferencePlugin(release?: string, metadataOnly = false) {
  const { dataset, metadata } = Effect.runSync(
    Effect.gen(function* () {
      const dataset = yield* Effect.cached(
        load(release).pipe(Effect.provide(services)),
      )
      const metadata = yield* Effect.cached(
        Effect.gen(function* () {
          if (metadataOnly) {
            return yield* Reflection.Reflection.use((service) =>
              service.loadEntries(data, ["v3", "v4"]),
            ).pipe(Effect.provide(layerReflection))
          }
          const { channels } = yield* dataset
          return Dataset.moduleEntries(channels)
        }),
      )
      return { dataset, metadata }
    }),
  )
  const channels = Effect.map(dataset, (value) => value.channels)
  const entries = () => Effect.runPromise(metadata)
  const plugin: Vite.Plugin = {
    name: "api-reference",
    resolveId(id) {
      if (id === voteModule || id === datasetModule) {
        return "\0" + id
      }
      return undefined
    },
    async load(id) {
      if (id === "\0" + voteModule) {
        const modules = (await entries())
          .filter((entry) => entry.data.version === "v4")
          .map(({ data: { modulePath, packageName, packageSlug } }) => ({
            modulePath,
            packageName,
            packageSlug,
          }))
        return virtualModule(modules)
      }
      if (id === "\0" + datasetModule) {
        return virtualModule(await Effect.runPromise(dataset))
      }
      return undefined
    },
  }
  return { plugin, channels, metadata: entries }
}
