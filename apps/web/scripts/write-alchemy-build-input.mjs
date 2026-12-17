import { writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { isPreviewJsonArchiveBranch } from "../src/features/api-reference/preview-json-archive.ts"

const output = fileURLToPath(
  new URL("../.alchemy-build-input.json", import.meta.url),
)
const remote = process.env.API_REFERENCE_REMOTE === "true"
const jsonArchives = process.env.API_REFERENCE_JSON_ARCHIVES

await writeFile(
  output,
  `${JSON.stringify({
    API_REFERENCE_CURRENT_DATASET: remote
      ? ""
      : (process.env.API_REFERENCE_CURRENT_DATASET ?? ""),
    API_REFERENCE_REMOTE: remote ? "true" : "",
    PUBLIC_POSTHOG_API_HOST: process.env.PUBLIC_POSTHOG_API_HOST ?? "",
    PUBLIC_POSTHOG_KEY: process.env.PUBLIC_POSTHOG_KEY ?? "",
    // Keys the website memo apart for builds that render archived releases on
    // demand, so they never reuse a build without those routes.
    ...(jsonArchives === "true"
      ? { API_REFERENCE_JSON_ARCHIVES: "true" }
      : jsonArchives !== "false" && isPreviewJsonArchiveBranch(process.env)
        ? { API_REFERENCE_JSON_ARCHIVES_PREVIEW: "true" }
        : {}),
  })}\n`,
)
