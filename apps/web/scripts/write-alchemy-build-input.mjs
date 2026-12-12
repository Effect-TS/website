import { writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

const output = fileURLToPath(
  new URL("../.alchemy-build-input.json", import.meta.url),
)

await writeFile(
  output,
  `${JSON.stringify({
    API_REFERENCE_CURRENT_DATASET:
      process.env.API_REFERENCE_CURRENT_DATASET ?? "",
    API_REFERENCE_REMOTE: process.env.API_REFERENCE_REMOTE ?? "",
    PUBLIC_POSTHOG_API_HOST: process.env.PUBLIC_POSTHOG_API_HOST ?? "",
    PUBLIC_POSTHOG_KEY: process.env.PUBLIC_POSTHOG_KEY ?? "",
  })}\n`,
)
