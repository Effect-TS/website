import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Url from "node:url"
import type * as Astro from "astro"
import type * as Vite from "vite"
import { assert, test, vi } from "vite-plus/test"
import {
  ARCHIVE_ROUTE_PATTERN,
  onRequest as archiveEntryOnRequest,
} from "../../../src/features/api-reference/archive-entry"
import type * as ArchiveMiddlewareModule from "../../../src/features/api-reference/archive-middleware"
import {
  apiDelivery,
  apiRoutes,
  resolveWebsiteRevision,
} from "../../../src/features/api-reference/routes"

const archiveMiddlewareOnRequest = vi.fn<Astro.MiddlewareHandler>()

vi.mock("cloudflare:workers", () => ({ env: {} }))
vi.mock(
  "../../../src/features/api-reference/archive-middleware",
  async (importOriginal) => {
    const actual = await importOriginal<typeof ArchiveMiddlewareModule>()
    return {
      ...actual,
      onRequest: (...args: Parameters<Astro.MiddlewareHandler>) =>
        archiveMiddlewareOnRequest(...args),
    }
  },
)

interface CapturedSetup {
  readonly routes: Array<Astro.InjectedRoute>
  readonly middlewares: Array<Astro.AstroIntegrationMiddleware>
  readonly configs: Array<Record<string, unknown>>
}

function runSetup(
  integration: Astro.AstroIntegration,
  command: "dev" | "build" | "preview" | "sync" = "build",
): CapturedSetup {
  const routes: Array<Astro.InjectedRoute> = []
  const middlewares: Array<Astro.AstroIntegrationMiddleware> = []
  const configs: Array<Record<string, unknown>> = []
  const hook = integration.hooks["astro:config:setup"]
  assert.isDefined(hook)
  void hook?.({
    command,
    injectRoute: (route) => {
      routes.push(route)
    },
    addMiddleware: (middleware) => {
      middlewares.push(middleware)
    },
    updateConfig: (config) => {
      configs.push(config)
      return config as Astro.AstroConfig
    },
  } as Parameters<NonNullable<typeof hook>>[0])
  return { routes, middlewares, configs }
}

test("default apiDelivery leaves routes unchanged and never injects SSR archive route or middleware", () => {
  const local = runSetup(apiDelivery(false), "build")
  assert.deepEqual(
    local.routes.map((route) => ({
      pattern: route.pattern,
      entrypoint: route.entrypoint,
      prerender: route.prerender,
    })),
    [
      {
        pattern: "/docs/[version]/api/releases.json",
        entrypoint: "./src/features/api-reference/serve.ts",
        prerender: false,
      },
      {
        pattern: "/docs/[version]/api/releases/[...path]",
        entrypoint: "./src/features/api-reference/serve.ts",
        prerender: false,
      },
      {
        pattern: "/api-assets/[...asset]",
        entrypoint: "./src/features/api-reference/serve.ts",
        prerender: false,
      },
    ],
  )
  assert.isEmpty(local.middlewares)
  assert.isEmpty(local.configs)

  const remote = runSetup(apiDelivery(true, { jsonArchives: false }), "build")
  assert.deepEqual(
    remote.routes.map((route) => route.pattern),
    ["/docs/[version]/api/[...path]", "/api-assets/[...asset]"],
  )
  assert.isEmpty(remote.middlewares)
  assert.isEmpty(remote.configs)
})

test("opt-in jsonArchives injects Archive.astro SSR route, middleware, and build-time revision define", () => {
  const revision = "0123456789abcdef0123456789abcdef01234567"
  const local = runSetup(
    apiDelivery(false, {
      jsonArchives: true,
      websiteRevision: revision,
    }),
    "build",
  )

  assert.deepEqual(
    local.routes.map((route) => route.pattern),
    [
      "/docs/[version]/api/releases.json",
      "/docs/[version]/api/releases/[...path]",
      "/api-assets/[...asset]",
      "/docs/[version]/api/releases/[release]/[...path]",
    ],
  )
  const archiveRoute = local.routes.at(-1)
  assert.isDefined(archiveRoute)
  assert.isFalse(archiveRoute?.prerender)
  assert.isTrue(
    String(archiveRoute?.entrypoint).endsWith(
      "/src/features/api-reference/pages/Archive.astro",
    ),
  )

  assert.equal(local.middlewares.length, 1)
  assert.equal(local.middlewares[0]?.order, "pre")
  assert.isTrue(
    String(local.middlewares[0]?.entrypoint).endsWith(
      "/src/features/api-reference/archive-entry.ts",
    ),
  )

  assert.equal(local.configs.length, 1)
  const vite = local.configs[0]?.vite as {
    readonly define?: Record<string, string>
    readonly plugins?: ReadonlyArray<Vite.Plugin>
  }
  assert.equal(vite.define?.__API_REFERENCE_JSON_ARCHIVES__, "true")
  assert.equal(
    vite.define?.__API_REFERENCE_WEBSITE_REVISION__,
    JSON.stringify(revision),
  )
  assert.isUndefined(vite.plugins)

  const remote = runSetup(
    apiDelivery(true, {
      jsonArchives: true,
      websiteRevision: revision,
    }),
    "build",
  )
  assert.deepEqual(
    remote.routes.map((route) => route.pattern),
    [
      "/docs/[version]/api/[...path]",
      "/api-assets/[...asset]",
      "/docs/[version]/api/releases/[release]/[...path]",
    ],
  )
  assert.equal(remote.middlewares.length, 1)
})

test("jsonArchives requires a valid non-empty build-specific WEBSITE_REVISION", () => {
  for (const invalid of [
    undefined,
    "",
    "   ",
    ".",
    "..",
    "a/b",
    "a\\b",
    "bad revision",
  ]) {
    assert.throws(
      () =>
        runSetup(
          apiDelivery(false, {
            jsonArchives: true,
            websiteRevision: invalid,
          }),
          "build",
        ),
      /WEBSITE_REVISION/,
    )
  }

  assert.equal(
    resolveWebsiteRevision("  0123456789abcdef0123456789abcdef01234567  "),
    "0123456789abcdef0123456789abcdef01234567",
  )
  assert.equal(resolveWebsiteRevision("local-smoke_1.0"), "local-smoke_1.0")
})

test("localBucketDir is rejected during builds and wired as a dev-only Vite plugin in astro dev", () => {
  const bucketDir = Path.join(Os.tmpdir(), "json420-route-test")
  assert.throws(
    () =>
      runSetup(
        apiDelivery(false, {
          jsonArchives: true,
          websiteRevision: "local-smoke",
          localBucketDir: bucketDir,
        }),
        "build",
      ),
    /API_REFERENCE_LOCAL_BUCKET/,
  )
  assert.throws(
    () =>
      runSetup(
        apiDelivery(false, {
          jsonArchives: false,
          localBucketDir: bucketDir,
        }),
        "build",
      ),
    /API_REFERENCE_LOCAL_BUCKET/,
  )

  const dev = runSetup(
    apiDelivery(false, {
      jsonArchives: true,
      websiteRevision: "local-smoke",
      localBucketDir: bucketDir,
    }),
    "dev",
  )
  const vite = dev.configs[0]?.vite as {
    readonly plugins?: ReadonlyArray<Vite.Plugin>
  }
  assert.equal(vite.plugins?.length, 1)
  assert.equal(vite.plugins?.[0]?.name, "api-reference-local-bucket")
  assert.equal(vite.plugins?.[0]?.apply, "serve")
})

test("apiRoutes keeps prerendered current and standalone release routes unchanged", () => {
  const current = runSetup(apiRoutes(), "build")
  assert.deepEqual(
    current.routes.map((route) => [route.pattern, route.prerender]),
    [
      ["/docs/[version]/api", true],
      ["/docs/[version]/api/[package]", true],
      ["/docs/[version]/api/[package]/[...module]", true],
    ],
  )
  const release = runSetup(apiRoutes("4.2.0"), "build")
  assert.deepEqual(
    release.routes.map((route) => [route.pattern, route.prerender]),
    [
      ["/docs/[version]/api/releases/4.2.0", true],
      ["/docs/[version]/api/releases/4.2.0/[package]", true],
      ["/docs/[version]/api/releases/4.2.0/[package]/[...module]", true],
    ],
  )
})

test("archive entry avoids static worker/Node imports", async () => {
  const entryPath = Url.fileURLToPath(
    new URL(
      "../../../src/features/api-reference/archive-entry.ts",
      import.meta.url,
    ),
  )
  const entrySource = await Fs.readFile(entryPath, "utf8")
  assert.notMatch(entrySource, /from\s+["']cloudflare:/)
  assert.notMatch(entrySource, /from\s+["']node:/)
  assert.notMatch(entrySource, /@effect\/platform-node/)
  assert.notMatch(entrySource, /from\s+["']\.\/local-bucket/)
  assert.notMatch(entrySource, /from\s+["']\.\/routes/)
  assert.notMatch(entrySource, /from\s+["']\.\/serve/)
  assert.notMatch(entrySource, /from\s+["']\.\/archive-middleware/)
  assert.match(entrySource, /import\(\s*["']\.\/archive-middleware["']\s*\)/)

  const middlewarePath = Url.fileURLToPath(
    new URL(
      "../../../src/features/api-reference/archive-middleware.ts",
      import.meta.url,
    ),
  )
  const source = await Fs.readFile(middlewarePath, "utf8")
  assert.notMatch(source, /from\s+["']node:/)
  assert.notMatch(source, /@effect\/platform-node/)
  assert.notMatch(source, /from\s+["']\.\/local-bucket/)
  assert.notMatch(source, /from\s+["']\.\/routes/)
})

test("archive entry passes through prerendered and non-archive requests without invoking archive middleware", async () => {
  archiveMiddlewareOnRequest.mockReset()

  const passThroughResponse = new Response("next", { status: 200 })
  const next = vi.fn(async () => passThroughResponse)

  const prerendered404 = {
    isPrerendered: true,
    routePattern: "/404",
  } as Parameters<Astro.MiddlewareHandler>[0]
  assert.strictEqual(
    await archiveEntryOnRequest(prerendered404, next),
    passThroughResponse,
  )

  const prerenderedArchive = {
    isPrerendered: true,
    routePattern: ARCHIVE_ROUTE_PATTERN,
  } as Parameters<Astro.MiddlewareHandler>[0]
  assert.strictEqual(
    await archiveEntryOnRequest(prerenderedArchive, next),
    passThroughResponse,
  )

  const nonArchiveSsr = {
    isPrerendered: false,
    routePattern: "/docs/[version]/api/[...path]",
  } as Parameters<Astro.MiddlewareHandler>[0]
  assert.strictEqual(
    await archiveEntryOnRequest(nonArchiveSsr, next),
    passThroughResponse,
  )

  assert.equal(next.mock.calls.length, 3)
  assert.equal(archiveMiddlewareOnRequest.mock.calls.length, 0)

  const archiveResponse = new Response("archive", { status: 200 })
  archiveMiddlewareOnRequest.mockResolvedValueOnce(archiveResponse)
  const archiveRequest = {
    isPrerendered: false,
    routePattern: ARCHIVE_ROUTE_PATTERN,
  } as Parameters<Astro.MiddlewareHandler>[0]
  assert.strictEqual(
    await archiveEntryOnRequest(archiveRequest, next),
    archiveResponse,
  )
  assert.equal(archiveMiddlewareOnRequest.mock.calls.length, 1)
  assert.strictEqual(
    archiveMiddlewareOnRequest.mock.calls[0]?.[0],
    archiveRequest,
  )
  assert.strictEqual(archiveMiddlewareOnRequest.mock.calls[0]?.[1], next)
})
