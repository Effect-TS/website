import * as Dataset from "@website/api-reference/Dataset"
import { navigationIndex } from "./navigation"
import { apiRoot } from "@website/api-reference/Release"
import { Layer, ManagedRuntime, Path } from "effect"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import type { ModuleEntry } from "@website/api-reference/ModuleDocument"
import * as Artifacts from "@website/api-reference/Artifacts"
import dataset from "virtual:api-dataset"

export const release = dataset.release
export const root = (version: string) => apiRoot(version, release)
export const entries = Dataset.moduleEntries(dataset.channels)
const runtime = ManagedRuntime.make(
  Dataset.layer.pipe(
    Layer.provide(Artifacts.layerLocal(dataset.directory)),
    Layer.provide(Layer.merge(NodeFileSystem.layer, Path.layer)),
  ),
)
if (import.meta.hot) {
  import.meta.hot.dispose(() => runtime.dispose())
}
export const getModule = (entry: ModuleEntry) =>
  runtime.runPromise(
    Dataset.Dataset.use((service) =>
      service.readDocument(entry, root(entry.data.version)),
    ),
  )

export const { packages, navigation } = navigationIndex(entries, release)
