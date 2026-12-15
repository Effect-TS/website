import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Effect from "effect/Effect"
import { assert, test, vi } from "vite-plus/test"
import {
  ARCHIVE_CACHE_HEADER,
  serveArchive,
  type ArchivePage,
} from "../../../src/features/api-reference/archive"
import {
  createArchiveMiddleware,
  serveLegacyFallback,
  type ArchiveMiddlewareContext,
} from "../../../src/features/api-reference/archive-middleware"
import { createFilesystemBucket } from "../../../src/features/api-reference/local-bucket"
import { ARCHIVE_ROUTE_PATTERN } from "../../../src/features/api-reference/archive-entry"
import * as Navigation from "../../../src/features/api-reference/release-navigation"
import { serve, type Bucket } from "../../../src/features/api-reference/serve"
import { makeEntry, seedArchiveRelease } from "./archive-test-helpers"

vi.mock("cloudflare:workers", () => ({ env: {} }))

function makeContext(
  pathname: string,
  options: {
    readonly method?: string
    readonly routePattern?: string
    readonly isPrerendered?: boolean
  } = {},
): ArchiveMiddlewareContext {
  const url = new URL(pathname, "https://effect.website")
  return {
    isPrerendered: options.isPrerendered ?? false,
    routePattern: options.routePattern ?? ARCHIVE_ROUTE_PATTERN,
    request: new Request(url, { method: options.method ?? "GET" }),
    url,
    locals: {},
  }
}

async function withTempDir<A>(
  prefix: string,
  run: (dir: string) => Promise<A>,
): Promise<A> {
  const dir = await Fs.mkdtemp(Path.join(Os.tmpdir(), prefix))
  try {
    return await run(dir)
  } finally {
    await Fs.rm(dir, { recursive: true, force: true })
  }
}

test("passes non-archive and prerendered routes straight through to next()", async () => {
  const serveArchiveSpy = vi.fn()
  const fallbackSpy = vi.fn()
  const middleware = createArchiveMiddleware({
    getBucket: () => undefined,
    getWebsiteRevision: () => "rev-1",
    serveArchive: serveArchiveSpy,
    serveFallback: fallbackSpy,
  })

  for (const ctx of [
    makeContext("/docs/v4/api", { routePattern: "/docs/[version]/api" }),
    makeContext("/docs/v4/api/releases.json", {
      routePattern: "/docs/[version]/api/releases.json",
    }),
    makeContext("/docs/v4/api/effect/Array", {
      routePattern: "/docs/[version]/api/[package]/[...module]",
      isPrerendered: true,
    }),
    makeContext("/api-assets/app.js", {
      routePattern: "/api-assets/[...asset]",
    }),
    makeContext("/docs/v4/api/releases/4.2.0/effect/Array", {
      isPrerendered: true,
    }),
  ]) {
    const response = await middleware(
      ctx,
      async () => new Response("passthrough"),
    )
    assert.equal(await response.text(), "passthrough")
    assert.notProperty(ctx.locals, "apiArchive")
  }

  assert.equal(serveArchiveSpy.mock.calls.length, 0)
  assert.equal(fallbackSpy.mock.calls.length, 0)
})

test("rejects non-GET/HEAD requests on archive route with 405", async () => {
  const serveArchiveSpy = vi.fn()
  const fallbackSpy = vi.fn()
  const nextSpy = vi.fn(async () => new Response("rendered"))
  const middleware = createArchiveMiddleware({
    getBucket: () => undefined,
    getWebsiteRevision: () => "rev-1",
    serveArchive: serveArchiveSpy,
    serveFallback: fallbackSpy,
  })

  const response = await middleware(
    makeContext("/docs/v4/api/releases/4.2.0/effect/Array", { method: "POST" }),
    nextSpy,
  )
  assert.equal(response.status, 405)
  assert.equal(response.headers.get("allow"), "GET, HEAD")
  assert.equal(serveArchiveSpy.mock.calls.length, 0)
  assert.equal(fallbackSpy.mock.calls.length, 0)
  assert.equal(nextSpy.mock.calls.length, 0)
})

test("returns 503 when build-time website revision is missing", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    const serveArchiveSpy = vi.fn()
    const nextSpy = vi.fn(async () => new Response("rendered"))
    const middleware = createArchiveMiddleware({
      getBucket: () => undefined,
      getWebsiteRevision: () => undefined,
      serveArchive: serveArchiveSpy,
    })

    const response = await middleware(
      makeContext("/docs/v4/api/releases/4.2.0/effect/Array"),
      nextSpy,
    )
    assert.equal(response.status, 503)
    assert.equal(serveArchiveSpy.mock.calls.length, 0)
    assert.equal(nextSpy.mock.calls.length, 0)
  } finally {
    errorSpy.mockRestore()
  }
})

test("sets locals.apiArchive before calling next() in render callback and skips fallback", async () => {
  const page = { channel: "v4", release: "4.2.0", entries: [] }
  const fallbackSpy = vi.fn()
  let seenLocal: unknown = undefined

  const middleware = createArchiveMiddleware({
    getBucket: () => undefined,
    getWebsiteRevision: () => "rev-abc",
    serveArchive: async (_bucket, _request, revision, render) => {
      assert.equal(revision, "rev-abc")
      const rendered = await render(page)
      const body = await rendered.text()
      return new Response(`wrapped:${body}`, {
        status: rendered.status,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })
    },
    serveFallback: fallbackSpy,
  })

  const context = makeContext("/docs/v4/api/releases/4.2.0/effect/Array")
  const response = await middleware(context, async () => {
    seenLocal = (context.locals as { apiArchive?: unknown }).apiArchive
    return new Response("astro-html")
  })

  assert.strictEqual(seenLocal, page)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), "wrapped:astro-html")
  assert.equal(fallbackSpy.mock.calls.length, 0)
})

test("returns cached archive response directly without invoking next() or fallback", async () => {
  const nextSpy = vi.fn(async () => new Response("should-not-render"))
  const fallbackSpy = vi.fn()
  const middleware = createArchiveMiddleware({
    getBucket: () => undefined,
    getWebsiteRevision: () => "rev-abc",
    serveArchive: async () =>
      new Response("cached-html", {
        status: 200,
        headers: { [ARCHIVE_CACHE_HEADER]: "HIT" },
      }),
    serveFallback: fallbackSpy,
  })

  const response = await middleware(
    makeContext("/docs/v4/api/releases/4.2.0/effect/Array"),
    nextSpy,
  )
  assert.equal(response.status, 200)
  assert.equal(await response.text(), "cached-html")
  assert.equal(nextSpy.mock.calls.length, 0)
  assert.equal(fallbackSpy.mock.calls.length, 0)
})

test("falls back to existing serve when serveArchive returns undefined", async () => {
  const renderId = "b".repeat(64)
  const files = new Map([
    ["catalog/v4.json", JSON.stringify({ releases: { "4.1.0": renderId } })],
    [
      `renders/${renderId}/docs/v4/api/releases/4.1.0/effect/Array/index.html`,
      "legacy-html-archive",
    ],
  ])
  const bucket: Bucket = {
    get: async (key) => {
      const value = files.get(key)
      return value === undefined
        ? null
        : {
            body: new Response(value).body!,
            text: async () => value,
            httpEtag: '"legacy"',
          }
    },
  }
  const nextSpy = vi.fn(async () => new Response("should-not-render"))
  const middleware = createArchiveMiddleware({
    getBucket: () => bucket,
    getWebsiteRevision: () => "rev-abc",
    serveArchive: async () => undefined,
    serveFallback: serveLegacyFallback,
  })

  const getRes = await middleware(
    makeContext("/docs/v4/api/releases/4.1.0/effect/Array"),
    nextSpy,
  )
  assert.equal(getRes.status, 200)
  assert.equal(await getRes.text(), "legacy-html-archive")

  const headRes = await middleware(
    makeContext("/docs/v4/api/releases/4.1.0/effect/Array", { method: "HEAD" }),
    nextSpy,
  )
  assert.equal(headRes.status, 200)
  assert.isNull(headRes.body)
  assert.equal(nextSpy.mock.calls.length, 0)
})

test("end-to-end middleware + real serveArchive + filesystem R2 substitute caches HTML and falls back for legacy releases", async () => {
  await withTempDir("archive-mw-e2e-", async (dir) => {
    const bucket = createFilesystemBucket(dir)
    const legacyRenderId = "d".repeat(64)

    await seedArchiveRelease(bucket, {
      entries: [makeEntry({ modulePath: "Array", packageModuleCount: 1 })],
    })
    await bucket.put(
      "catalog/v4.json",
      JSON.stringify({ releases: { "4.1.0": legacyRenderId } }),
    )
    await bucket.put(
      `renders/${legacyRenderId}/docs/v4/api/releases/4.1.0/effect/Array/index.html`,
      "<html>legacy-4.1.0</html>",
    )

    let renderCount = 0
    const run = (revision: string, pathname: string, method = "GET") => {
      const ctx = makeContext(pathname, { method })
      return createArchiveMiddleware({
        getBucket: () => createFilesystemBucket(dir),
        getWebsiteRevision: () => revision,
        serveArchive,
      })(ctx, async () => {
        renderCount += 1
        const page = (ctx.locals as { apiArchive?: ArchivePage }).apiArchive
        assert.isDefined(page)
        return new Response(
          `<html><body>${page?.release}:${page?.entry?.id ?? "index"}</body></html>`,
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        )
      })
    }

    // 1. Cold MISS renders via Archive.astro (next) and caches HTML to disk.
    const res1 = await run(
      "rev-build-1",
      "/docs/v4/api/releases/4.2.0/effect/Array",
    )
    assert.equal(res1.status, 200)
    assert.equal(res1.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(
      await res1.text(),
      "<html><body>4.2.0:v4/effect/Array</body></html>",
    )
    assert.equal(renderCount, 1)

    // 2. Warm HIT from a fresh bucket instance skips next().
    const res2 = await run(
      "rev-build-1",
      "/docs/v4/api/releases/4.2.0/effect/Array",
    )
    assert.equal(res2.status, 200)
    assert.equal(res2.headers.get(ARCHIVE_CACHE_HEADER), "HIT")
    assert.equal(
      await res2.text(),
      "<html><body>4.2.0:v4/effect/Array</body></html>",
    )
    assert.equal(renderCount, 1)

    // 3. HEAD hits cached HTML with null body.
    const resHead = await run(
      "rev-build-1",
      "/docs/v4/api/releases/4.2.0/effect/Array",
      "HEAD",
    )
    assert.equal(resHead.status, 200)
    assert.equal(resHead.headers.get(ARCHIVE_CACHE_HEADER), "HIT")
    assert.isNull(resHead.body)
    assert.equal(renderCount, 1)

    // 4. Different WEBSITE_REVISION misses cache and re-renders.
    const res3 = await run(
      "rev-build-2",
      "/docs/v4/api/releases/4.2.0/effect/Array",
    )
    assert.equal(res3.status, 200)
    assert.equal(res3.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(renderCount, 2)

    // 5. Release without JSON pointer falls back to legacy HTML archive.
    const resLegacy = await run(
      "rev-build-1",
      "/docs/v4/api/releases/4.1.0/effect/Array",
    )
    assert.equal(resLegacy.status, 200)
    assert.isNull(resLegacy.headers.get(ARCHIVE_CACHE_HEADER))
    assert.equal(await resLegacy.text(), "<html>legacy-4.1.0</html>")
    assert.equal(renderCount, 2)

    // 6. Mixed + duplicate releases.json dedupes 4.2.0 and merges legacy 4.1.0.
    await bucket.put(
      "catalog/v4.json",
      JSON.stringify({
        releases: { "4.1.0": legacyRenderId, "4.2.0": legacyRenderId },
      }),
    )
    const mixedRes = await Effect.runPromise(
      serve(createFilesystemBucket(dir), "/docs/v4/api/releases.json", false, {
        jsonArchives: true,
      }),
    )
    assert.equal(mixedRes.status, 200)
    const mixedReleases: unknown = await mixedRes.json()
    assert.isTrue(Navigation.isReleaseList("v4", mixedReleases))
    assert.deepEqual(mixedReleases, ["4.2.0", "4.1.0"])

    const mixedHead = await Effect.runPromise(
      serve(createFilesystemBucket(dir), "/docs/v4/api/releases.json", true, {
        jsonArchives: true,
      }),
    )
    assert.equal(mixedHead.status, 200)
    assert.isNull(mixedHead.body)

    // 7. Legacy fallback HEAD succeeds with null body and no X-Archive-Cache.
    const resLegacyHead = await run(
      "rev-build-1",
      "/docs/v4/api/releases/4.1.0/effect/Array",
      "HEAD",
    )
    assert.equal(resLegacyHead.status, 200)
    assert.isNull(resLegacyHead.headers.get(ARCHIVE_CACHE_HEADER))
    assert.isNull(resLegacyHead.body)
  })
})

test("JSON-only archive bucket populates release picker list and supports cold/warm HEAD", async () => {
  await withTempDir("archive-mw-json-only-", async (dir) => {
    const bucket = createFilesystemBucket(dir)
    await seedArchiveRelease(bucket, {
      entries: [makeEntry({ modulePath: "Option", packageModuleCount: 1 })],
    })

    // Release picker list returns ["4.2.0"] only when jsonArchives is enabled.
    const releasesOff = await Effect.runPromise(
      serve(createFilesystemBucket(dir), "/docs/v4/api/releases.json", false),
    )
    assert.deepEqual(await releasesOff.json(), [])

    const releasesOn = await Effect.runPromise(
      serve(createFilesystemBucket(dir), "/docs/v4/api/releases.json", false, {
        jsonArchives: true,
      }),
    )
    const list: unknown = await releasesOn.json()
    assert.isTrue(Navigation.isReleaseList("v4", list))
    assert.deepEqual(list, ["4.2.0"])

    const runner = createArchiveMiddleware({
      getBucket: () => createFilesystemBucket(dir),
      getWebsiteRevision: () => "rev-json-only",
      serveArchive,
    })
    const runHead = (pathname: string) => {
      const ctx = makeContext(pathname, { method: "HEAD" })
      return runner(ctx, async () => {
        const page = (ctx.locals as { apiArchive?: ArchivePage }).apiArchive
        assert.isDefined(page)
        return new Response(`<html>${page?.release}</html>`, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })
      })
    }

    // Release picker destination probe uses HEAD before navigation.
    const coldHeadRes = await runHead(
      "/docs/v4/api/releases/4.2.0/effect/Option",
    )
    assert.equal(coldHeadRes.status, 200)
    assert.equal(coldHeadRes.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.isNull(coldHeadRes.body)

    const missingHeadRes = await runHead(
      "/docs/v4/api/releases/4.2.0/effect/Missing",
    )
    assert.equal(missingHeadRes.status, 404)
    assert.isNull(missingHeadRes.body)

    // Picker falls back to package when module does not exist in target release.
    const destination = await Navigation.destination(
      "/docs/v4/api/releases/4.2.0",
      "/effect/Missing",
      "#anchor",
      async (path) => (await runHead(path)).ok,
    )
    assert.equal(destination, "/docs/v4/api/releases/4.2.0/effect")
  })
})
