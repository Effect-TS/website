import * as Url from "node:url"
import type * as Astro from "astro"

const prefix = "/docs/[version]/api"

/** Prerender the channel root, package pages and modules under a single release root. */
export function apiRoutes(release?: string): Astro.AstroIntegration {
  const root = prefix + (release ? "/releases/" + release : "")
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
            pattern: root + suffix,
            entrypoint: Url.fileURLToPath(
              new URL("./pages/" + page + ".astro", import.meta.url),
            ),
            prerender: true,
          })
        }
      },
    },
  }
}

/** Local builds serve current pages statically. Remote builds also route current pages through the Worker. */
export function apiDelivery(remote: boolean): Astro.AstroIntegration {
  return {
    name: "api-delivery",
    hooks: {
      "astro:config:setup": ({ injectRoute }) => {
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
