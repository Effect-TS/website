declare module "virtual:api-vote-modules" {
  import type { ApiModuleEntry } from "@/features/motw-vote/vote-data"
  const modules: ReadonlyArray<ApiModuleEntry>
  export default modules
}
declare module "virtual:api-dataset" {
  import type { ModuleEntry } from "@website/api-reference/Artifacts"
  const dataset: {
    readonly release?: string
    readonly directory: string
    readonly entries: ReadonlyArray<ModuleEntry>
  }
  export default dataset
}
