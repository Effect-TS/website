declare module "virtual:api-vote-modules" {
  import type { ApiModuleEntry } from "@/features/motw-vote/vote-data"
  const modules: ReadonlyArray<ApiModuleEntry>
  export default modules
}
declare module "virtual:api-dataset" {
  import type { Manifest } from "@website/api-reference/Dataset"
  const dataset: {
    readonly release?: string | undefined
    readonly directory: string
    readonly channels: Manifest["channels"]
  }
  export default dataset
}
