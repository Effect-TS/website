import * as Url from "node:url"
import { ARCHIVE_ROUTE_PATTERN } from "./archive-entry"
import type * as Astro from "astro"
import { localApiReferenceBucketPlugin } from "./local-bucket"

const prefix = "/docs/[version]/api"

export interface ApiDeliveryOptions {
  readonly jsonArchives?: boolean | undefined
  readonly localBucketDir?: string | undefined
}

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
export function apiDelivery(
  remote: boolean,
  options: ApiDeliveryOptions = {},
): Astro.AstroIntegration {
  return {
    name: "api-delivery",
    hooks: {
      "astro:config:setup": ({
        command,
        injectRoute,
        addMiddleware,
        updateConfig,
      }) => {
        const localBucketDir = options.localBucketDir?.trim()
        if (localBucketDir && command === "build") {
          throw new Error(
            "API_REFERENCE_LOCAL_BUCKET is only allowed during local dev, never in builds",
          )
        }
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
        if (options.jsonArchives !== true) {
          return
        }
        if (command === "build") {
          injectRoute({
            pattern: "/_internal/purge-api-archive",
            entrypoint: "./src/features/api-reference/purge-archive.ts",
            prerender: false,
          })
        }
        const devPlugins =
          localBucketDir && command === "dev"
            ? [localApiReferenceBucketPlugin(localBucketDir)]
            : []
        updateConfig({
          vite: {
            define: {
              __API_REFERENCE_JSON_ARCHIVES__: "true",
            },
            ...(devPlugins.length > 0 ? { plugins: devPlugins } : {}),
          },
        })
        injectRoute({
          pattern: ARCHIVE_ROUTE_PATTERN,
          entrypoint: Url.fileURLToPath(
            new URL("./pages/Archive.astro", import.meta.url),
          ),
          prerender: false,
        })
        addMiddleware({
          order: "pre",
          entrypoint: Url.fileURLToPath(
            new URL("./archive-entry.ts", import.meta.url),
          ),
        })
      },
    },
  }
}
