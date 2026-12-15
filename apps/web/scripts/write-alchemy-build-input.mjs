import { writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { isPreviewJsonArchiveBranch } from "../src/features/api-reference/preview-json-archive.ts"

const output = fileURLToPath(
  new URL("../.alchemy-build-input.json", import.meta.url),
)
const remote = process.env.API_REFERENCE_REMOTE === "true"
const explicitJsonArchives = process.env.API_REFERENCE_JSON_ARCHIVES === "true"
const previewJsonArchivesBranch =
  process.env.API_REFERENCE_JSON_ARCHIVES !== "false" &&
  isPreviewJsonArchiveBranch(process.env)

await writeFile(
  output,
  `${JSON.stringify({
    API_REFERENCE_CURRENT_DATASET: remote
      ? ""
      : (process.env.API_REFERENCE_CURRENT_DATASET ?? ""),
    API_REFERENCE_REMOTE: remote ? "true" : "",
    PUBLIC_POSTHOG_API_HOST: process.env.PUBLIC_POSTHOG_API_HOST ?? "",
    PUBLIC_POSTHOG_KEY: process.env.PUBLIC_POSTHOG_KEY ?? "",
    ...(explicitJsonArchives
      ? {
          API_REFERENCE_JSON_ARCHIVES: "true",
          WEBSITE_REVISION: process.env.WEBSITE_REVISION ?? "",
        }
      : previewJsonArchivesBranch
        ? {
            API_REFERENCE_JSON_ARCHIVES_PREVIEW: "true",
          }
        : {}),
  })}\n`,
)
