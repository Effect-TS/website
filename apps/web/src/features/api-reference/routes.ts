import { fileURLToPath } from "node:url"
import type { AstroIntegration } from "astro"

export function apiRoutes(release?: string): AstroIntegration {
  const prefix = "/docs/[version]/api" + (release ? "/releases/" + release : "")
  return {
    name: "api-pages",
    hooks: {
      "astro:config:setup": ({ injectRoute }) => {
        for (const [suffix, page] of [
          ["", "Index"],
          ["/[package]", "Package"],
          ["/[package]/[...module]", "Module"],
        ] as const) {
          injectRoute({
            pattern: prefix + suffix,
            entrypoint: fileURLToPath(
              new URL("./pages/" + page + ".astro", import.meta.url),
            ),
            prerender: true,
          })
        }
      },
    },
  }
}

export function apiDelivery(remote: boolean): AstroIntegration {
  return {
    name: "api-delivery",
    hooks: {
      "astro:config:setup": ({ injectRoute }) => {
        const prefix = "/docs/[version]/api"
        const patterns = remote
          ? [prefix + "/[...path]"]
          : [prefix + "/releases.json", prefix + "/releases/[...path]"]
        for (const pattern of [...patterns, "/api-assets/[...asset]"]) {
          injectRoute({
            pattern,
            entrypoint: "./src/features/api-reference/serve.ts",
            prerender: false,
          })
        }
      },
    },
  }
}
