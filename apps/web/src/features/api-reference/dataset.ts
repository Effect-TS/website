import * as Dataset from "@website/api-reference/Dataset"
import * as Navigation from "./navigation"
import * as ApiReference from "@website/domain/ApiReference"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Path from "effect/Path"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as Artifacts from "@website/api-reference/Artifacts"
import dataset from "virtual:api-dataset"

export const release = dataset.release
export const root = (version: string) => ApiReference.apiRoot(version, release)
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
export const getModule = (entry: Dataset.ModuleEntry) =>
  runtime.runPromise(
    Dataset.Dataset.use((service) =>
      service.readDocument(entry, root(entry.data.version)),
    ),
  )

export const { packages, navigation } = Navigation.navigationIndex(
  entries,
  release,
)
export const currentReleases = Navigation.currentReleases(entries, release)
