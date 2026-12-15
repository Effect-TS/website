import * as Url from "node:url"
import { ARCHIVE_ROUTE_PATTERN } from "./archive-entry"
import type * as Astro from "astro"
import { localApiReferenceBucketPlugin } from "./local-bucket"

const prefix = "/docs/[version]/api"

const REVISION_PATTERN = /^[A-Za-z0-9._-]+$/

export interface ApiDeliveryOptions {
  readonly jsonArchives?: boolean | undefined
  readonly websiteRevision?: string | undefined
  readonly localBucketDir?: string | undefined
}

export function resolveWebsiteRevision(value: string | undefined): string {
  const revision = value?.trim() ?? ""
  if (
    revision.length === 0 ||
    revision === "." ||
    revision === ".." ||
    !REVISION_PATTERN.test(revision)
  ) {
    throw new Error(
      "API_REFERENCE_JSON_ARCHIVES=true requires WEBSITE_REVISION to be set to a non-empty path-safe build revision",
    )
  }
  return revision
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
        const websiteRevision = resolveWebsiteRevision(options.websiteRevision)
        const devPlugins =
          localBucketDir && command === "dev"
            ? [localApiReferenceBucketPlugin(localBucketDir)]
            : []
        updateConfig({
          vite: {
            define: {
              __API_REFERENCE_JSON_ARCHIVES__: "true",
              __API_REFERENCE_WEBSITE_REVISION__:
                JSON.stringify(websiteRevision),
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
