import { gzipSync } from "node:zlib"
import { assert, describe, test } from "vite-plus/test"
import {
  modulePathKey,
  parseArchiveRoute,
} from "../../../src/features/api-reference/archive-data.ts"
import {
  serveArchive,
  type ArchiveBucket,
  type ArchiveBucketObject,
  type ArchivePage,
} from "../../../src/features/api-reference/archive.ts"
import {
  makeDocument,
  makeEntry,
  REVISION_A,
  REVISION_B,
  seedArchiveRelease,
  sha256,
} from "./archive-test-helpers.ts"

interface FakeBucketController {
  readonly bucket: ArchiveBucket
  readonly store: Map<string, string>
  readonly gets: Array<string>
  readonly puts: Array<string>
  failGet?: ((key: string) => boolean) | undefined
}

function createFakeBucket(
  initial: ReadonlyArray<readonly [string, string]> = [],
  options?: { readonly withArrayBuffer?: boolean },
): FakeBucketController {
  const store = new Map<string, string>(initial)
  const gets: Array<string> = []
  const puts: Array<string> = []
  const withArrayBuffer = options?.withArrayBuffer ?? false
  // Built separately so a `put` spy is allowed even if ArchiveBucket drops it;
  // the archive server must never write to R2.
  const bucket = {
    async get(key: string): Promise<ArchiveBucketObject | null> {
      gets.push(key)
      if (controller.failGet?.(key)) {
        throw new Error(`Simulated R2 get failure for ${key}`)
      }
      const value = store.get(key)
      if (value === undefined) {
        return null
      }
      return {
        body: new Response(value).body,
        text: async () => value,
        httpEtag: '"fake-etag"',
        ...(withArrayBuffer
          ? {
              arrayBuffer: async () => new TextEncoder().encode(value).buffer,
            }
          : {}),
      }
    },
    async put(key: string, value: string): Promise<void> {
      puts.push(key)
      store.set(key, value)
    },
  }
  const controller: FakeBucketController = { bucket, store, gets, puts }
  return controller
}

const req = (path: string, init?: RequestInit) =>
  new Request(`https://effect.website${path}`, init)

const htmlResponse = (
  body: BodyInit | null,
  headers?: HeadersInit,
  status = 200,
) =>
  new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  })

const okRender = async () => htmlResponse("<html>ok</html>")

const PUBLIC_CACHE_CONTROL =
  "public, max-age=60, s-maxage=86400, must-revalidate"
const CACHE_TAG = "api-archive,api-archive-v4-4.2.0"
const INDEX_PATH = "/docs/v4/api/releases/4.2.0"
const PACKAGE_PATH = "/docs/v4/api/releases/4.2.0/effect"
const MODULE_PATH = "/docs/v4/api/releases/4.2.0/effect/Array"
const NESTED_MODULE_PATH =
  "/docs/v4/api/releases/4.2.0/effect/unstable/http/HttpClient"

function timingMetrics(response: Response | undefined): Array<string> {
  return (response?.headers.get("server-timing") ?? "")
    .split(",")
    .map((part) => part.split(";", 1)[0]?.trim() ?? "")
    .filter((name) => name.length > 0)
}

function assertNotShareable(response: Response | undefined, message: string) {
  const cacheControl = response?.headers.get("cache-control") ?? ""
  assert.match(cacheControl, /no-store|private/i, message)
  assert.notMatch(cacheControl, /public|s-maxage/i, message)
}

const datasetReads = (fake: FakeBucketController) =>
  fake.gets.filter((key) => key.startsWith("archive/v1/datasets/")).length

describe("serveArchive", () => {
  test("returns undefined for non-archive routes, non-read methods, absent pointers, and missing bucket", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    let renders = 0
    const render = async () => {
      renders += 1
      return htmlResponse("<html>ok</html>")
    }

    for (const request of [
      req("/docs/v4/api"),
      req("/docs/v4/api/effect/Array"),
      req("/docs/v4/api/releases.json"),
      req("/blog/post"),
      req(INDEX_PATH, { method: "POST" }),
    ]) {
      assert.isUndefined(await serveArchive(fake.bucket, request, render))
    }
    assert.equal(fake.gets.length, 0)

    // Absent release pointer falls back to the legacy HTML path.
    assert.isUndefined(
      await serveArchive(
        fake.bucket,
        req("/docs/v4/api/releases/4.9.9/effect/Array"),
        render,
      ),
    )
    assert.deepEqual(fake.gets, ["archive/v1/v4/4.9.9.json"])

    assert.isUndefined(await serveArchive(undefined, req(MODULE_PATH), render))
    assert.equal(renders, 0)
    assert.equal(fake.puts.length, 0)
  })

  test("validates archive routes and returns 404 without hitting R2 or render", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    let renders = 0
    const render = async () => {
      renders += 1
      return htmlResponse("<html>ok</html>")
    }

    for (const path of [
      "/docs/v4/api/releases",
      "/docs/v4/api/releases/",
      "/docs/latest/api/releases/4.2.0",
      "/docs/v4/api/releases/3.9.0",
      "/docs/v4/api/releases/3.9.0/effect/Array",
      "/docs/v4/api/releases/not-semver",
      "/docs/v4/api/releases/4.2.0/UPPERCASE",
      "/docs/v4/api/releases/4.2.0/releases/Array",
      "/docs/v4/api/releases/4.2.0/effect//Array",
      "/docs/v4/api/releases/4.2.0/effect/Array//",
      "/docs/v4/api/releases/4.2.0/%2e%2e/secret",
      "/docs/v4/api/releases/4.2.0/effect/..%2Fsecret",
      "/docs/v4/api/releases/4.2.0/effect/%252e%252e",
      "/docs/v4/api/releases/4.2.0/effect/%ZZ",
    ]) {
      const response = await serveArchive(fake.bucket, req(path), render)
      assert.equal(response?.status, 404, path)
    }
    assert.equal(fake.gets.length, 0)
    assert.equal(renders, 0)

    assert.equal(
      parseArchiveRoute("/docs/v4/api/releases/4.2.0/effect/%2e%2e/secret")
        ._tag,
      "Invalid",
    )
    assert.equal(
      parseArchiveRoute("/docs/v4/api/releases/4.2.0/effect/../secret")._tag,
      "Invalid",
    )
  })

  test("renders index, package, and module pages with resolved links, public cache policy, and Server-Timing, and 404s unknown members", async () => {
    const fake = createFakeBucket([], { withArrayBuffer: true })
    await seedArchiveRelease(fake.store)
    const seenPages: Array<ArchivePage> = []
    const render = async (page: ArchivePage) => {
      seenPages.push(page)
      const kind = page.entry
        ? `module:${page.entry.id}`
        : page.packageSlug
          ? `package:${page.packageSlug}`
          : "index"
      return htmlResponse(`<html><body>${kind}</body></html>`, {
        "x-robots-tag": "noindex",
      })
    }

    const indexRes = await serveArchive(fake.bucket, req(INDEX_PATH), render)
    assert.equal(indexRes?.status, 200)
    assert.equal(await indexRes?.text(), "<html><body>index</body></html>")
    assert.equal(indexRes?.headers.get("cache-control"), PUBLIC_CACHE_CONTROL)
    assert.equal(indexRes?.headers.get("x-robots-tag"), "noindex")
    assert.isNull(indexRes?.headers.get("x-archive-cache"))
    assert.sameMembers(timingMetrics(indexRes), ["pointer", "index", "astro"])
    assert.equal(seenPages[0]?.entries.length, 2)
    assert.isUndefined(seenPages[0]?.packageSlug)
    assert.isUndefined(seenPages[0]?.entry)
    assert.isFalse(fake.gets.some((k) => k.startsWith("archive/v1/objects/")))

    const pkgRes = await serveArchive(fake.bucket, req(PACKAGE_PATH), render)
    assert.equal(pkgRes?.status, 200)
    assert.equal(
      await pkgRes?.text(),
      "<html><body>package:effect</body></html>",
    )
    assert.sameMembers(timingMetrics(pkgRes), ["pointer", "index", "astro"])
    assert.equal(seenPages[1]?.packageSlug, "effect")
    assert.isUndefined(seenPages[1]?.entry)
    assert.isFalse(fake.gets.some((k) => k.startsWith("archive/v1/objects/")))

    const modRes = await serveArchive(
      fake.bucket,
      req(NESTED_MODULE_PATH),
      render,
    )
    assert.equal(modRes?.status, 200)
    assert.equal(
      await modRes?.text(),
      "<html><body>module:v4/effect/unstable/http/HttpClient</body></html>",
    )
    assert.equal(modRes?.headers.get("cache-control"), PUBLIC_CACHE_CONTROL)
    assert.sameMembers(timingMetrics(modRes), [
      "pointer",
      "index",
      "module",
      "astro",
    ])
    const modPage = seenPages[2]
    assert.equal(modPage?.packageSlug, "effect")
    assert.equal(modPage?.entry?.id, "v4/effect/unstable/http/HttpClient")
    assert.equal(
      modPage?.document?.commentHtml,
      '<p>See <a href="/docs/v4/api/releases/4.2.0/effect/Option">Option</a> and <a href="/docs/v4/api/releases/4.2.0/effect/Effect">Effect</a>.</p>',
    )
    assert.equal(
      modPage?.document?.sourceUrl,
      `https://github.com/Effect-TS/effect/blob/${REVISION_A}/packages/effect/src/Array.ts#L1`,
    )
    assert.equal(
      modPage?.document?.examples[0]?.sourceUrl,
      `https://github.com/Effect-TS/effect/blob/${REVISION_A}/packages/effect/src/Array.ts#L12`,
    )
    assert.equal(
      modPage?.document?.groups[0]?.declarations[0]?.commentHtml,
      '<p>Creates an <a href="/docs/v4/api/releases/4.2.0/effect/Array">Array</a>.</p>',
    )
    assert.equal(
      modPage?.document?.groups[0]?.declarations[0]?.sourceUrl,
      "https://example.com/external-doc",
    )
    assert.deepEqual(modPage?.snippets, {
      "sig:make": "<pre><code>highlighted</code></pre>",
    })

    for (const missing of [
      "/docs/v4/api/releases/4.2.0/does-not-exist",
      "/docs/v4/api/releases/4.2.0/effect/NoSuchModule",
    ]) {
      assert.equal(
        (await serveArchive(fake.bucket, req(missing), render))?.status,
        404,
        missing,
      )
    }
    assert.equal(seenPages.length, 3)
    assert.equal(fake.puts.length, 0)
  })

  test("renders every GET on demand and never writes rendered HTML to R2", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store, { release: "4.2.0" })
    await seedArchiveRelease(fake.store, { release: "4.3.0" })
    let renders = 0
    const render = async (page: ArchivePage) => {
      renders += 1
      return htmlResponse(
        `<html>render-${renders}:${page.release}:${page.entry?.id ?? "root"}</html>`,
      )
    }

    for (const [path, expected] of [
      [MODULE_PATH, "<html>render-1:4.2.0:v4/effect/Array</html>"],
      [`${MODULE_PATH}/`, "<html>render-2:4.2.0:v4/effect/Array</html>"],
      [
        "/docs/v4/api/releases/4.3.0/effect/Array",
        "<html>render-3:4.3.0:v4/effect/Array</html>",
      ],
    ] as const) {
      const response = await serveArchive(fake.bucket, req(path), render)
      assert.equal(response?.status, 200, path)
      assert.equal(await response?.text(), expected, path)
      assert.isNull(response?.headers.get("x-archive-cache"), path)
    }
    assert.equal(renders, 3)
    assert.equal(fake.puts.length, 0)
    assert.deepEqual(
      [...fake.store.keys()].filter(
        (key) =>
          !/^archive\/v1\/(?:v4\/[^/]+|datasets\/[0-9a-f]{64}|objects\/[0-9a-f]{64})\.json$/.test(
            key,
          ),
      ),
      [],
    )
  })

  test("memoizes the verified index per bucket and dataset digest while re-reading the pointer every request", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)

    // Concurrent cold requests do not share pending I/O: each verifies itself.
    const concurrent = await Promise.all([
      serveArchive(fake.bucket, req(INDEX_PATH), okRender),
      serveArchive(fake.bucket, req(PACKAGE_PATH), okRender),
    ])
    assert.deepEqual(
      concurrent.map((response) => response?.status),
      [200, 200],
    )
    assert.equal(datasetReads(fake), 2)

    // Warm: same bucket + digest skips the dataset read but still reads pointer.
    fake.gets.length = 0
    const warm = await serveArchive(fake.bucket, req(MODULE_PATH), okRender)
    assert.equal(warm?.status, 200)
    assert.include(fake.gets, "archive/v1/v4/4.2.0.json")
    assert.equal(datasetReads(fake), 0)
    assert.sameMembers(timingMetrics(warm), [
      "pointer",
      "index",
      "module",
      "astro",
    ])

    // A different bucket instance does not reuse the memo.
    const other = createFakeBucket([...fake.store])
    await serveArchive(other.bucket, req(INDEX_PATH), okRender)
    assert.equal(datasetReads(other), 1)

    // A new pointer digest for the release verifies the new dataset.
    await seedArchiveRelease(fake.store, {
      entries: [makeEntry({ revision: REVISION_B })],
    })
    fake.gets.length = 0
    let seen: ArchivePage | undefined
    const repointed = await serveArchive(
      fake.bucket,
      req(MODULE_PATH),
      async (page) => {
        seen = page
        return htmlResponse("<html>ok</html>")
      },
    )
    assert.equal(repointed?.status, 200)
    assert.equal(datasetReads(fake), 1)
    assert.equal(seen?.entry?.data.revision, REVISION_B)
    assert.equal(fake.puts.length, 0)
  })

  test("answers cold HEAD requests from validated route membership without rendering", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    let renders = 0
    const render = async () => {
      renders += 1
      return htmlResponse("<html>head-body</html>")
    }

    for (const path of [
      INDEX_PATH,
      PACKAGE_PATH,
      MODULE_PATH,
      NESTED_MODULE_PATH,
    ]) {
      const head = await serveArchive(
        createFakeBucket([...fake.store]).bucket,
        req(path, { method: "HEAD" }),
        render,
      )
      assert.equal(head?.status, 200, path)
      assert.isNull(head?.body, path)
      assert.equal(
        head?.headers.get("content-type"),
        "text/html; charset=utf-8",
        path,
      )
      assert.equal(head?.headers.get("cache-control"), PUBLIC_CACHE_CONTROL)
      const metrics = timingMetrics(head)
      assert.includeMembers(metrics, ["pointer", "index"], path)
      assert.notInclude(metrics, "astro", path)
    }

    for (const missing of [
      "/docs/v4/api/releases/4.2.0/does-not-exist",
      "/docs/v4/api/releases/4.2.0/effect/Missing",
    ]) {
      const head = await serveArchive(
        fake.bucket,
        req(missing, { method: "HEAD" }),
        render,
      )
      assert.equal(head?.status, 404, missing)
      assert.isNull(head?.body, missing)
    }

    // Ineligible HEAD (cookie) still answers without render but is not public.
    const headCookie = await serveArchive(
      fake.bucket,
      req(MODULE_PATH, { method: "HEAD", headers: { cookie: "session=1" } }),
      render,
    )
    assert.equal(headCookie?.status, 200)
    assert.notMatch(
      headCookie?.headers.get("cache-control") ?? "",
      /public|s-maxage/,
    )

    // Corrupt dataset fails closed on a cold HEAD.
    const corrupt = createFakeBucket()
    const { datasetDigest } = await seedArchiveRelease(corrupt.store)
    const dKey = `archive/v1/datasets/${datasetDigest}.json`
    corrupt.store.set(dKey, corrupt.store.get(dKey)! + " ")
    const headCorrupt = await serveArchive(
      corrupt.bucket,
      req(MODULE_PATH, { method: "HEAD" }),
      render,
    )
    assert.equal(headCorrupt?.status, 503)
    assert.equal(headCorrupt?.headers.get("cache-control"), "no-store")

    assert.equal(renders, 0)
    assert.equal(fake.puts.length, 0)
  })

  test("marks ineligible requests and private responses no-store, including PostHog cookies", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)

    const posthogCookie =
      "ph_phc_AbC123_xyz-9_posthog=%7B%22distinct_id%22%3A%220194%22%7D"
    for (const [name, path, headers] of [
      ["request no-store", MODULE_PATH, { "cache-control": "no-store" }],
      ["non-HTML request", MODULE_PATH, { accept: "application/json" }],
      ["PostHog-only cookie", MODULE_PATH, { cookie: posthogCookie }],
      ["auth cookie", MODULE_PATH, { cookie: "session=secret" }],
      ["Authorization header", MODULE_PATH, { authorization: "Bearer x" }],
      ["query string", `${MODULE_PATH}?variant=1`, {}],
    ] as const) {
      const response = await serveArchive(
        fake.bucket,
        req(path, { headers }),
        okRender,
      )
      assert.equal(response?.status, 200, name)
      assert.equal(await response?.text(), "<html>ok</html>", name)
      assertNotShareable(response, name)
    }

    for (const [name, headers, status] of [
      ["Set-Cookie", { "set-cookie": "session=abc; Path=/; HttpOnly" }, 200],
      [
        "Cache-Control private",
        { "cache-control": "private, max-age=60" },
        200,
      ],
      ["Cache-Control no-store", { "cache-control": "no-store" }, 200],
      ["CDN private", { "cdn-cache-control": "private" }, 200],
      ["zero shared lifetime", { "cache-control": "public, s-maxage=0" }, 200],
      ["500 error", {}, 500],
    ] as const) {
      const response = await serveArchive(fake.bucket, req(MODULE_PATH), () =>
        Promise.resolve(htmlResponse(`<html>${name}</html>`, headers, status)),
      )
      assert.equal(response?.status, status, name)
      assertNotShareable(response, name)
      if (name === "Set-Cookie") {
        assert.equal(
          response?.headers.get("set-cookie"),
          "session=abc; Path=/; HttpOnly",
        )
      }
    }
    assert.equal(fake.puts.length, 0)
  })

  test("streams the first rendered chunk without waiting for the rest and propagates cancellation", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    const encoder = new TextEncoder()

    let releaseRest!: () => void
    const rest = new Promise<void>((resolve) => {
      releaseRest = resolve
    })
    let pulls = 0
    const response = await Promise.race([
      serveArchive(fake.bucket, req(MODULE_PATH), async () =>
        htmlResponse(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                pulls += 1
                if (pulls === 1) {
                  controller.enqueue(encoder.encode("<html>first"))
                  return
                }
                await rest
                controller.enqueue(encoder.encode("rest</html>"))
                controller.close()
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      ),
      new Promise<"blocked">((resolve) =>
        setTimeout(() => resolve("blocked"), 1_000),
      ),
    ])
    assert.notEqual(response, "blocked", "serveArchive buffered the body")
    const reader = (response as Response).body!.getReader()
    const first = await reader.read()
    assert.equal(new TextDecoder().decode(first.value), "<html>first")
    releaseRest()
    const second = await reader.read()
    assert.equal(new TextDecoder().decode(second.value), "rest</html>")
    assert.isTrue((await reader.read()).done)

    let cancelled = false
    const cancellable = await serveArchive(
      fake.bucket,
      req(MODULE_PATH),
      async () =>
        htmlResponse(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(encoder.encode("chunk"))
            },
            cancel() {
              cancelled = true
            },
          }),
        ),
    )
    await cancellable?.body?.cancel("client aborted")
    assert.isTrue(cancelled)
    assert.equal(fake.puts.length, 0)
  })

  test("returns 503 no-store on storage errors, schema errors, hash mismatches, missing referenced objects, and render throws", async () => {
    const expect503 = async (
      fake: FakeBucketController,
      path = INDEX_PATH,
      render: () => Promise<Response> = okRender,
    ) => {
      const res = await serveArchive(fake.bucket, req(path), render)
      assert.equal(res?.status, 503, path)
      assert.equal(res?.headers.get("cache-control"), "no-store", path)
      assert.equal(fake.puts.length, 0, path)
    }

    const seedRaw = (store: Map<string, string>, dataset: object) => {
      const datasetJson = JSON.stringify(dataset)
      const datasetDigest = sha256(datasetJson)
      store.set(`archive/v1/datasets/${datasetDigest}.json`, datasetJson)
      store.set(
        "archive/v1/v4/4.2.0.json",
        JSON.stringify({ format: 1, dataset: datasetDigest }),
      )
    }

    // Storage error on release pointer
    {
      const fake = createFakeBucket()
      fake.failGet = () => true
      await expect503(fake)
    }
    // Corrupt release pointer
    {
      const fake = createFakeBucket([
        [
          "archive/v1/v4/4.2.0.json",
          JSON.stringify({ format: 2, dataset: "bad" }),
        ],
      ])
      await expect503(fake)
    }
    // Missing dataset file
    {
      const fake = createFakeBucket()
      const { datasetDigest } = await seedArchiveRelease(fake.store)
      fake.store.delete(`archive/v1/datasets/${datasetDigest}.json`)
      await expect503(fake)
    }
    // Dataset SHA-256 mismatch
    {
      const fake = createFakeBucket()
      const { datasetDigest } = await seedArchiveRelease(fake.store)
      const key = `archive/v1/datasets/${datasetDigest}.json`
      fake.store.set(key, fake.store.get(key)! + " ")
      await expect503(fake)
    }
    // Dataset channel/release mismatch with valid SHA-256
    {
      const fake = createFakeBucket()
      const entry = makeEntry()
      const obj = JSON.stringify({ document: makeDocument(), snippets: {} })
      const objDigest = sha256(obj)
      fake.store.set(`archive/v1/objects/${objDigest}.json`, obj)
      seedRaw(fake.store, {
        format: 1,
        channel: "v4",
        release: "4.3.0",
        entries: [entry],
        objects: { [entry.id]: objDigest },
      })
      await expect503(fake)
    }
    // Dataset with missing object mapping
    {
      const fake = createFakeBucket()
      seedRaw(fake.store, {
        format: 1,
        channel: "v4",
        release: "4.2.0",
        entries: [makeEntry()],
        objects: {},
      })
      await expect503(fake, MODULE_PATH)
    }
    // Missing module object
    {
      const fake = createFakeBucket()
      const { objects } = await seedArchiveRelease(fake.store)
      fake.store.delete(`archive/v1/objects/${objects["v4/effect/Array"]}.json`)
      await expect503(fake, MODULE_PATH)
    }
    // Module object SHA-256 mismatch
    {
      const fake = createFakeBucket()
      const { objects } = await seedArchiveRelease(fake.store)
      const key = `archive/v1/objects/${objects["v4/effect/Array"]}.json`
      fake.store.set(key, fake.store.get(key)! + " ")
      await expect503(fake, MODULE_PATH)
    }
    // Module object schema invalid with valid SHA-256
    {
      const fake = createFakeBucket()
      const entry = makeEntry()
      const badObj = JSON.stringify({
        document: { invalid: true },
        snippets: {},
      })
      const badObjDigest = sha256(badObj)
      fake.store.set(`archive/v1/objects/${badObjDigest}.json`, badObj)
      seedRaw(fake.store, {
        format: 1,
        channel: "v4",
        release: "4.2.0",
        entries: [entry],
        objects: { [entry.id]: badObjDigest },
      })
      await expect503(fake, MODULE_PATH)
    }
    // Render throws
    {
      const fake = createFakeBucket()
      await seedArchiveRelease(fake.store)
      await expect503(fake, MODULE_PATH, async () => {
        throw new Error("render boom")
      })
    }
  })

  test("sets the public policy and release Cache-Tag only on cacheable pages and never forwards stale directives", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    await seedArchiveRelease(fake.store, { release: "4.3.0" })
    const staleRender = async () =>
      htmlResponse("<html>ok</html>", {
        "cache-control":
          "public, max-age=5, stale-while-revalidate=600, stale-if-error=86400",
        "cdn-cache-control": "max-age=600, stale-while-revalidate=600",
        "cloudflare-cdn-cache-control": "max-age=600, stale-if-error=600",
        "surrogate-control": "max-age=600, stale-while-revalidate=600",
        "cache-tag": "origin-tag",
      })
    const assertNoStale = (response: Response | undefined, name: string) => {
      for (const [header, value] of response?.headers ?? []) {
        assert.notMatch(value, /stale-/i, `${name}: ${header}`)
      }
      for (const header of [
        "cdn-cache-control",
        "cloudflare-cdn-cache-control",
        "surrogate-control",
      ]) {
        assert.isNull(response?.headers.get(header), `${name}: ${header}`)
      }
    }

    for (const path of [INDEX_PATH, PACKAGE_PATH, MODULE_PATH]) {
      const response = await serveArchive(fake.bucket, req(path), staleRender)
      assert.equal(response?.status, 200, path)
      assert.equal(
        response?.headers.get("cache-control"),
        PUBLIC_CACHE_CONTROL,
        path,
      )
      assert.equal(response?.headers.get("cache-tag"), CACHE_TAG, path)
      assertNoStale(response, path)
    }
    const head = await serveArchive(
      fake.bucket,
      req(MODULE_PATH, { method: "HEAD" }),
      staleRender,
    )
    assert.equal(head?.headers.get("cache-control"), PUBLIC_CACHE_CONTROL)
    assert.equal(head?.headers.get("cache-tag"), CACHE_TAG)

    const other = await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.3.0/effect/Array"),
      staleRender,
    )
    assert.equal(
      other?.headers.get("cache-tag"),
      "api-archive,api-archive-v4-4.3.0",
    )

    // Private requests, private responses, errors, and 404s carry no tag.
    for (const [name, response] of [
      [
        "cookie",
        await serveArchive(
          fake.bucket,
          req(MODULE_PATH, { headers: { cookie: "a=1" } }),
          staleRender,
        ),
      ],
      [
        "cookie HEAD",
        await serveArchive(
          fake.bucket,
          req(MODULE_PATH, { method: "HEAD", headers: { cookie: "a=1" } }),
          staleRender,
        ),
      ],
      [
        "no-cache response",
        await serveArchive(fake.bucket, req(MODULE_PATH), async () =>
          htmlResponse("<html>ok</html>", { "cache-control": "no-cache" }),
        ),
      ],
      [
        "500",
        await serveArchive(fake.bucket, req(MODULE_PATH), async () =>
          htmlResponse("<html>err</html>", { "cache-tag": "x" }, 500),
        ),
      ],
      [
        "404",
        await serveArchive(
          fake.bucket,
          req("/docs/v4/api/releases/4.2.0/effect/Missing"),
          staleRender,
        ),
      ],
    ] as const) {
      assertNotShareable(response, name)
      assert.isNull(response?.headers.get("cache-tag"), name)
      assertNoStale(response, name)
    }
  })

  describe("by-path layout", () => {
    const ARRAY_ID = "v4/effect/Array"
    const isModuleKey = (key: string) => key.startsWith("archive/v1/modules/")

    // Move each module object to its by-path key and repoint the release.
    async function seedByPath(
      store: Map<string, string | Uint8Array<ArrayBuffer>>,
      options?: { readonly gzip?: boolean },
    ) {
      const strings = new Map<string, string>()
      const seeded = await seedArchiveRelease(strings)
      const gzip = options?.gzip ?? false
      const encode = (value: string) => (gzip ? gzipSync(value) : value)
      const suffix = gzip ? ".gz" : ""
      const dKey = `archive/v1/datasets/${seeded.datasetDigest}.json`
      store.set(dKey + suffix, encode(strings.get(dKey)!))
      const moduleKeys: Record<string, string> = {}
      for (const [id, digest] of Object.entries(seeded.objects)) {
        const key = modulePathKey(seeded.datasetDigest, id) + suffix
        moduleKeys[id] = key
        store.set(
          key,
          encode(strings.get(`archive/v1/objects/${digest}.json`)!),
        )
      }
      store.set(
        "archive/v1/v4/4.2.0.json",
        JSON.stringify({
          format: 1,
          dataset: seeded.datasetDigest,
          layout: "by-path",
          ...(gzip ? { encoding: "gzip" } : {}),
        }),
      )
      return { ...seeded, moduleKeys }
    }

    // A bucket whose reads can be held open, to observe overlapping requests.
    function createGatedBucket(
      store: Map<string, string | Uint8Array<ArrayBuffer>>,
    ) {
      const gets: Array<string> = []
      const gates = new Map<string, Promise<void>>()
      const hold = (key: string) => {
        let release!: () => void
        gates.set(key, new Promise<void>((resolve) => (release = resolve)))
        return release
      }
      const bucket: ArchiveBucket = {
        async get(key) {
          gets.push(key)
          await gates.get(key)
          const value = store.get(key)
          if (value === undefined) {
            return null
          }
          return {
            body: new Response(value).body,
            text: async () => new Response(value).text(),
          }
        },
      }
      return { bucket, gets, hold }
    }

    const until = async (predicate: () => boolean) => {
      for (let i = 0; i < 50 && !predicate(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      assert.isTrue(predicate(), "condition not reached")
    }

    test("modulePathKey keeps the channel in the module id and has no gzip suffix", () => {
      const digest = "d".repeat(64)
      assert.equal(
        modulePathKey(digest, "v4/effect/unstable/http/HttpClient"),
        `archive/v1/modules/${digest}/v4/effect/unstable/http/HttpClient.json`,
      )
      for (const [d, id] of [
        ["not-hex", ARRAY_ID],
        [digest, "v4/effect/../secret"],
        [digest, "v4//Array"],
      ]) {
        assert.throws(() => modulePathKey(d, id))
      }
    })

    test("reads the module while the index loads, then verifies it against the dataset", async () => {
      const store = new Map<string, string | Uint8Array<ArrayBuffer>>()
      const { datasetDigest, moduleKeys } = await seedByPath(store)
      const dKey = `archive/v1/datasets/${datasetDigest}.json`
      const gated = createGatedBucket(store)
      const releaseIndex = gated.hold(dKey)
      const releaseModule = gated.hold(moduleKeys[ARRAY_ID])
      let seen: ArchivePage | undefined
      const pending = serveArchive(
        gated.bucket,
        req(MODULE_PATH),
        async (page) => {
          seen = page
          return htmlResponse("<html>ok</html>")
        },
      )

      // Both reads are in flight while neither has returned.
      await until(() => gated.gets.length === 3)
      assert.deepEqual(gated.gets, [
        "archive/v1/v4/4.2.0.json",
        moduleKeys[ARRAY_ID],
        dKey,
      ])
      releaseModule()
      releaseIndex()
      const response = await pending
      assert.equal(response?.status, 200)
      assert.equal(seen?.entry?.id, ARRAY_ID)
      assert.deepEqual(seen?.snippets, {
        "sig:make": "<pre><code>highlighted</code></pre>",
      })
      assert.equal(response?.headers.get("cache-control"), PUBLIC_CACHE_CONTROL)
      assert.equal(response?.headers.get("cache-tag"), CACHE_TAG)
      assert.include(
        response?.headers.get("server-timing") ?? "",
        "desc=json-by-path",
      )
      assert.sameMembers(timingMetrics(response), [
        "pointer",
        "index",
        "module",
        "astro",
      ])
    })

    test("404s routes missing from the index without waiting for the speculative read", async () => {
      const store = new Map<string, string | Uint8Array<ArrayBuffer>>()
      const { datasetDigest } = await seedByPath(store)
      // An object planted at a non-member's key is never used.
      store.set(
        modulePathKey(datasetDigest, "v4/effect/Planted"),
        JSON.stringify({ document: makeDocument(), snippets: {} }),
      )
      const gated = createGatedBucket(store)
      let renders = 0
      const render = async () => {
        renders += 1
        return htmlResponse("<html>ok</html>")
      }
      for (const missing of ["Missing", "Planted"]) {
        const key = modulePathKey(datasetDigest, `v4/effect/${missing}`)
        gated.hold(key) // never released
        const response = await serveArchive(
          gated.bucket,
          req(`/docs/v4/api/releases/4.2.0/effect/${missing}`),
          render,
        )
        assert.equal(response?.status, 404, missing)
        assert.include(gated.gets, key)
      }
      // A missing package never speculates past one module key.
      gated.gets.length = 0
      const pkg = await serveArchive(
        gated.bucket,
        req("/docs/v4/api/releases/4.2.0/nope"),
        render,
      )
      assert.equal(pkg?.status, 404)
      assert.isFalse(gated.gets.some(isModuleKey))
      assert.equal(renders, 0)
    })

    test("fails closed when the by-path object is missing, mismatched, or tampered", async () => {
      // Valid schema but not the bytes the verified dataset names.
      const other = JSON.stringify({
        document: makeDocument({ since: "4.1.0" }),
        snippets: {},
      })
      for (const [name, mutate] of [
        ["missing", (store, key) => store.delete(key)],
        ["mismatched", (store, key) => store.set(key, other)],
        [
          "tampered",
          (store, key) => store.set(key, `${String(store.get(key))} `),
        ],
      ] as const satisfies ReadonlyArray<
        readonly [
          string,
          (
            store: Map<string, string | Uint8Array<ArrayBuffer>>,
            key: string,
          ) => unknown,
        ]
      >) {
        const store = new Map<string, string | Uint8Array<ArrayBuffer>>()
        const { moduleKeys } = await seedByPath(store)
        mutate(store, moduleKeys[ARRAY_ID])
        const response = await serveArchive(
          createGatedBucket(store).bucket,
          req(MODULE_PATH),
          okRender,
        )
        assert.equal(response?.status, 503, name)
        assert.equal(response?.headers.get("cache-control"), "no-store", name)
        assert.isNull(response?.headers.get("cache-tag"), name)
      }
    })

    test("decompresses gzip from the .json.gz key before verifying", async () => {
      const store = new Map<string, string | Uint8Array<ArrayBuffer>>()
      const { moduleKeys } = await seedByPath(store, { gzip: true })
      const gated = createGatedBucket(store)
      let seen: ArchivePage | undefined
      const response = await serveArchive(
        gated.bucket,
        req(NESTED_MODULE_PATH),
        async (page) => {
          seen = page
          return htmlResponse("<html>ok</html>")
        },
      )
      assert.equal(response?.status, 200)
      assert.equal(seen?.entry?.id, "v4/effect/unstable/http/HttpClient")
      assert.include(
        gated.gets,
        moduleKeys["v4/effect/unstable/http/HttpClient"],
      )
      assert.isTrue(
        gated.gets.some((key) => isModuleKey(key) && key.endsWith(".gz")),
      )
      assert.include(
        response?.headers.get("server-timing") ?? "",
        "desc=gzip-by-path",
      )
    })

    test("index, package, HEAD, and the content-addressed layout never read by-path keys", async () => {
      const store = new Map<string, string | Uint8Array<ArrayBuffer>>()
      await seedByPath(store)
      const gated = createGatedBucket(store)
      for (const request of [
        req(INDEX_PATH),
        req(PACKAGE_PATH),
        req(MODULE_PATH, { method: "HEAD" }),
      ]) {
        const response = await serveArchive(gated.bucket, request, okRender)
        assert.equal(response?.status, 200, `${request.method} ${request.url}`)
      }
      assert.isFalse(gated.gets.some(isModuleKey))

      // Pointers without a layout keep reading objects/<digest>.json after the index.
      const legacy = createFakeBucket()
      await seedArchiveRelease(legacy.store)
      const response = await serveArchive(
        legacy.bucket,
        req(MODULE_PATH),
        okRender,
      )
      assert.equal(response?.status, 200)
      assert.isFalse(legacy.gets.some(isModuleKey))
      const objectRead = legacy.gets.findIndex((key) =>
        key.startsWith("archive/v1/objects/"),
      )
      const datasetRead = legacy.gets.findIndex((key) =>
        key.startsWith("archive/v1/datasets/"),
      )
      assert.isAbove(objectRead, datasetRead)
      assert.include(response?.headers.get("server-timing") ?? "", "desc=json")
      assert.notInclude(response?.headers.get("server-timing") ?? "", "by-path")
    })
  })
})
