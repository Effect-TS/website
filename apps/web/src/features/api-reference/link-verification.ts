import type { AstroIntegration } from "astro"
import { fileURLToPath } from "node:url"
import { verifyApiReferenceLinks } from "../../../scripts/verify-api-reference-links.mjs"

/**
 * Fails the website build when generated API reference pages link to missing
 * pages or fragments. It runs once the static output exists, so Alchemy never
 * uploads the assets of a build that fails it. `astro dev` never runs it.
 */
export function apiReferenceLinkVerification(): AstroIntegration {
  return {
    name: "api-reference-link-verification",
    hooks: {
      "astro:build:done": async ({ dir }) => {
        await verifyApiReferenceLinks(fileURLToPath(dir))
      },
    },
  }
}
