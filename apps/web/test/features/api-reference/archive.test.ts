import { gzipSync } from "node:zlib"
import { assert, describe, test } from "vite-plus/test"
import {
  modulePathKey,
  parseArchiveRoute,
} from "../../../src/features/api-reference/archive-data.ts"
import {
  serveArchive,
  type ArchiveBucket,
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

type StoredValue = string | Uint8Array<ArrayBuffer>

interface FakeBucket<V extends StoredValue> {
  readonly bucket: ArchiveBucket
  readonly store: Map<string, V>
  readonly gets: Array<string>
  readonly puts: Array<string>
  /** Holds reads of `key` open until the returned function is called. */
  readonly hold: (key: string) => () => void
  failGet?: ((key: string) => boolean) | undefined
}

/**
 * In-memory R2 stand-in that records every read. It also exposes a `put` spy
 * that `ArchiveBucket` does not declare, so a server that tried to write to R2
 * would be caught by the explicit no-write test.
 */
function createFakeBucket<V extends StoredValue = string>(
  store: Map<string, V> = new Map(),
  options?: { readonly withArrayBuffer?: boolean },
): FakeBucket<V> {
  const gets: Array<string> = []
  const puts: Array<string> = []
  const gates = new Map<string, Promise<void>>()
  const bucket = {
    async get(key: string) {
      gets.push(key)
      await gates.get(key)
      if (fake.failGet?.(key)) {
        throw new Error(`Simulated R2 get failure for ${key}`)
      }
      const value = store.get(key)
      if (value === undefined) {
        return null
      }
      return {
        body: new Response(value).body,
        text: () => new Response(value).text(),
        httpEtag: '"fake-etag"',
        ...(options?.withArrayBuffer
          ? { arrayBuffer: () => new Response(value).arrayBuffer() }
          : {}),
      }
    },
    async put(key: string, value: V): Promise<void> {
      puts.push(key)
      store.set(key, value)
    },
  }
  const hold = (key: string) => {
    let release!: () => void
    gates.set(key, new Promise<void>((resolve) => (release = resolve)))
    return release
  }
  const fake: FakeBucket<V> = { bucket, store, gets, puts, hold }
  return fake
}

async function seededBucket(options?: Parameters<typeof createFakeBucket>[1]) {
  const fake = createFakeBucket(new Map<string, string>(), options)
  return { fake, ...(await seedArchiveRelease(fake.store)) }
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

/** A render callback that records every page it is asked to render. */
function recordRender(
  body: (page: ArchivePage, index: number) => string = () => "<html>ok</html>",
) {
  const pages: Array<ArchivePage> = []
  const render = async (page: ArchivePage) => {
    pages.push(page)
    return htmlResponse(body(page, pages.length))
  }
  return { pages, render }
}

const PUBLIC_CACHE_CONTROL =
  "public, max-age=60, s-maxage=86400, must-revalidate"
const CACHE_TAG = "api-archive,api-archive-v4-4.2.0"
const POINTER_KEY = "archive/v1/v4/4.2.0.json"
const INDEX_PATH = "/docs/v4/api/releases/4.2.0"
const PACKAGE_PATH = "/docs/v4/api/releases/4.2.0/effect"
const MODULE_PATH = "/docs/v4/api/releases/4.2.0/effect/Array"
const NESTED_MODULE_PATH =
  "/docs/v4/api/releases/4.2.0/effect/unstable/http/HttpClient"
const PAGE_METRICS = ["pointer", "index", "astro"]
const MODULE_METRICS = ["pointer", "index", "module", "astro"]

const datasetKey = (digest: string) => `archive/v1/datasets/${digest}.json`
const objectKey = (digest: string) => `archive/v1/objects/${digest}.json`
const appendSpace = (store: Map<string, StoredValue>, key: string) =>
  store.set(key, `${String(store.get(key))} `)

const serverTiming = (response: Response | undefined) =>
  response?.headers.get("server-timing") ?? ""

function timingMetrics(response: Response | undefined): Array<string> {
  return serverTiming(response)
    .split(",")
    .map((part) => part.split(";", 1)[0]?.trim() ?? "")
    .filter((name) => name.length > 0)
}

function assertPublic(response: Response | undefined, message?: string) {
  assert.equal(response?.status, 200, message)
  assert.equal(
    response?.headers.get("cache-control"),
    PUBLIC_CACHE_CONTROL,
    message,
  )
  assert.equal(response?.headers.get("cache-tag"), CACHE_TAG, message)
}

function assertNotShareable(response: Response | undefined, message: string) {
  const cacheControl = response?.headers.get("cache-control") ?? ""
  assert.match(cacheControl, /no-store|private/i, message)
  assert.notMatch(cacheControl, /public|s-maxage/i, message)
}

function assertUnavailable(response: Response | undefined, message?: string) {
  assert.equal(response?.status, 503, message)
  assert.equal(response?.headers.get("cache-control"), "no-store", message)
  assert.isNull(response?.headers.get("cache-tag"), message)
}

const datasetReads = (fake: { readonly gets: ReadonlyArray<string> }) =>
  fake.gets.filter((key) => key.startsWith("archive/v1/datasets/")).length

describe("serveArchive", () => {
  test("returns undefined for non-archive routes, non-read methods, absent pointers, and missing bucket", async () => {
    const { fake } = await seededBucket()
    const { pages, render } = recordRender()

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
    assert.equal(pages.length, 0)
  })

  test("validates archive routes and returns 404 without hitting R2 or render", async () => {
    const { fake } = await seededBucket()
    const { pages, render } = recordRender()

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
    assert.equal(pages.length, 0)

    for (const path of [
      "/docs/v4/api/releases/4.2.0/effect/%2e%2e/secret",
      "/docs/v4/api/releases/4.2.0/effect/../secret",
    ]) {
      assert.equal(parseArchiveRoute(path)._tag, "Invalid", path)
    }
  })

  test("renders index, package, and module pages with resolved links, public cache policy, and Server-Timing, and 404s unknown members", async () => {
    const { fake } = await seededBucket({ withArrayBuffer: true })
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
    const readsObjects = () =>
      fake.gets.some((key) => key.startsWith("archive/v1/objects/"))

    const indexRes = await serveArchive(fake.bucket, req(INDEX_PATH), render)
    assertPublic(indexRes)
    assert.equal(await indexRes?.text(), "<html><body>index</body></html>")
    assert.equal(indexRes?.headers.get("x-robots-tag"), "noindex")
    assert.isNull(indexRes?.headers.get("x-archive-cache"))
    assert.sameMembers(timingMetrics(indexRes), PAGE_METRICS)
    assert.equal(seenPages[0]?.entries.length, 2)
    assert.isUndefined(seenPages[0]?.packageSlug)
    assert.isUndefined(seenPages[0]?.entry)
    assert.isFalse(readsObjects())

    const pkgRes = await serveArchive(fake.bucket, req(PACKAGE_PATH), render)
    assertPublic(pkgRes)
    assert.equal(
      await pkgRes?.text(),
      "<html><body>package:effect</body></html>",
    )
    assert.sameMembers(timingMetrics(pkgRes), PAGE_METRICS)
    assert.equal(seenPages[1]?.packageSlug, "effect")
    assert.isUndefined(seenPages[1]?.entry)
    assert.isFalse(readsObjects())

    const modRes = await serveArchive(
      fake.bucket,
      req(NESTED_MODULE_PATH),
      render,
    )
    assertPublic(modRes)
    assert.equal(
      await modRes?.text(),
      "<html><body>module:v4/effect/unstable/http/HttpClient</body></html>",
    )
    assert.sameMembers(timingMetrics(modRes), MODULE_METRICS)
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
  })

  test("renders every GET on demand and never writes rendered HTML to R2", async () => {
    const { fake } = await seededBucket()
    await seedArchiveRelease(fake.store, { release: "4.3.0" })
    const { pages, render } = recordRender(
      (page, n) =>
        `<html>render-${n}:${page.release}:${page.entry?.id ?? "root"}</html>`,
    )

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
    assert.equal(pages.length, 3)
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
    const { fake } = await seededBucket()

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
    assert.include(fake.gets, POINTER_KEY)
    assert.equal(datasetReads(fake), 0)
    assert.sameMembers(timingMetrics(warm), MODULE_METRICS)

    // A different bucket instance does not reuse the memo.
    const other = createFakeBucket(new Map(fake.store))
    await serveArchive(other.bucket, req(INDEX_PATH), okRender)
    assert.equal(datasetReads(other), 1)

    // A new pointer digest for the release verifies the new dataset.
    await seedArchiveRelease(fake.store, {
      entries: [makeEntry({ revision: REVISION_B })],
    })
    fake.gets.length = 0
    const { pages, render } = recordRender()
    const repointed = await serveArchive(fake.bucket, req(MODULE_PATH), render)
    assert.equal(repointed?.status, 200)
    assert.equal(datasetReads(fake), 1)
    assert.equal(pages[0]?.entry?.data.revision, REVISION_B)
  })

  test("answers cold HEAD requests from validated route membership without rendering", async () => {
    const { fake } = await seededBucket()
    const { pages, render } = recordRender()

    for (const path of [
      INDEX_PATH,
      PACKAGE_PATH,
      MODULE_PATH,
      NESTED_MODULE_PATH,
    ]) {
      // A fresh bucket per path keeps every request cold.
      const head = await serveArchive(
        createFakeBucket(new Map(fake.store)).bucket,
        req(path, { method: "HEAD" }),
        render,
      )
      assertPublic(head, path)
      assert.isNull(head?.body, path)
      assert.equal(
        head?.headers.get("content-type"),
        "text/html; charset=utf-8",
        path,
      )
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
    const corrupt = await seededBucket()
    appendSpace(corrupt.fake.store, datasetKey(corrupt.datasetDigest))
    assertUnavailable(
      await serveArchive(
        corrupt.fake.bucket,
        req(MODULE_PATH, { method: "HEAD" }),
        render,
      ),
    )

    assert.equal(pages.length, 0)
  })

  test("marks ineligible requests and private responses no-store, including PostHog cookies", async () => {
    const { fake } = await seededBucket()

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
  })

  test("streams the first rendered chunk without waiting for the rest and propagates cancellation", async () => {
    const { fake } = await seededBucket()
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
  })

  test("returns 503 no-store on storage errors, schema errors, hash mismatches, missing referenced objects, and render throws", async () => {
    const expect503 = async (
      name: string,
      fake: FakeBucket<string>,
      path = INDEX_PATH,
      render: () => Promise<Response> = okRender,
    ) => {
      assertUnavailable(
        await serveArchive(fake.bucket, req(path), render),
        name,
      )
    }

    // Writes a dataset whose digest is valid but whose contents are not.
    const seedRaw = (store: Map<string, string>, dataset: object) => {
      const datasetJson = JSON.stringify(dataset)
      const datasetDigest = sha256(datasetJson)
      store.set(datasetKey(datasetDigest), datasetJson)
      store.set(
        POINTER_KEY,
        JSON.stringify({ format: 1, dataset: datasetDigest }),
      )
    }
    const seedObject = (store: Map<string, string>, value: object) => {
      const json = JSON.stringify(value)
      const digest = sha256(json)
      store.set(objectKey(digest), json)
      return digest
    }

    {
      const fake = createFakeBucket()
      fake.failGet = () => true
      await expect503("storage error on release pointer", fake)
    }
    {
      const fake = createFakeBucket(
        new Map([[POINTER_KEY, JSON.stringify({ format: 2, dataset: "bad" })]]),
      )
      await expect503("corrupt release pointer", fake)
    }
    {
      const { fake, datasetDigest } = await seededBucket()
      fake.store.delete(datasetKey(datasetDigest))
      await expect503("missing dataset file", fake)
    }
    {
      const { fake, datasetDigest } = await seededBucket()
      appendSpace(fake.store, datasetKey(datasetDigest))
      await expect503("dataset SHA-256 mismatch", fake)
    }
    {
      const fake = createFakeBucket()
      const entry = makeEntry()
      const objDigest = seedObject(fake.store, {
        document: makeDocument(),
        snippets: {},
      })
      seedRaw(fake.store, {
        format: 1,
        channel: "v4",
        release: "4.3.0",
        entries: [entry],
        objects: { [entry.id]: objDigest },
      })
      await expect503("dataset channel/release mismatch", fake)
    }
    {
      const fake = createFakeBucket()
      seedRaw(fake.store, {
        format: 1,
        channel: "v4",
        release: "4.2.0",
        entries: [makeEntry()],
        objects: {},
      })
      await expect503("missing object mapping", fake, MODULE_PATH)
    }
    {
      const { fake, objects } = await seededBucket()
      fake.store.delete(objectKey(objects["v4/effect/Array"]))
      await expect503("missing module object", fake, MODULE_PATH)
    }
    {
      const { fake, objects } = await seededBucket()
      appendSpace(fake.store, objectKey(objects["v4/effect/Array"]))
      await expect503("module object SHA-256 mismatch", fake, MODULE_PATH)
    }
    {
      const fake = createFakeBucket()
      const entry = makeEntry()
      const badObjDigest = seedObject(fake.store, {
        document: { invalid: true },
        snippets: {},
      })
      seedRaw(fake.store, {
        format: 1,
        channel: "v4",
        release: "4.2.0",
        entries: [entry],
        objects: { [entry.id]: badObjDigest },
      })
      await expect503("module object schema invalid", fake, MODULE_PATH)
    }
    {
      const { fake } = await seededBucket()
      await expect503("render throws", fake, MODULE_PATH, async () => {
        throw new Error("render boom")
      })
    }
  })

  test("sets the public policy and release Cache-Tag only on cacheable pages and never forwards stale directives", async () => {
    const { fake } = await seededBucket()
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

    for (const [name, request] of [
      ["index", req(INDEX_PATH)],
      ["package", req(PACKAGE_PATH)],
      ["module", req(MODULE_PATH)],
      ["HEAD", req(MODULE_PATH, { method: "HEAD" })],
    ] as const) {
      const response = await serveArchive(fake.bucket, request, staleRender)
      assertPublic(response, name)
      assertNoStale(response, name)
    }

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
    const NESTED_ID = "v4/effect/unstable/http/HttpClient"
    const isModuleKey = (key: string) => key.startsWith("archive/v1/modules/")

    // Seed a release, move each module object to its by-path key, and repoint.
    async function seedByPath(options?: { readonly gzip?: boolean }) {
      const strings = new Map<string, string>()
      const seeded = await seedArchiveRelease(strings)
      const store = new Map<string, StoredValue>()
      const gzip = options?.gzip ?? false
      const encode = (value: string) => (gzip ? gzipSync(value) : value)
      const suffix = gzip ? ".gz" : ""
      const dKey = datasetKey(seeded.datasetDigest)
      store.set(dKey + suffix, encode(strings.get(dKey)!))
      const moduleKeys: Record<string, string> = {}
      for (const [id, digest] of Object.entries(seeded.objects)) {
        const key = modulePathKey(seeded.datasetDigest, id) + suffix
        moduleKeys[id] = key
        store.set(key, encode(strings.get(objectKey(digest))!))
      }
      store.set(
        POINTER_KEY,
        JSON.stringify({
          format: 1,
          dataset: seeded.datasetDigest,
          layout: "by-path",
          ...(gzip ? { encoding: "gzip" } : {}),
        }),
      )
      return { ...seeded, dKey, moduleKeys, fake: createFakeBucket(store) }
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
        modulePathKey(digest, NESTED_ID),
        `archive/v1/modules/${digest}/${NESTED_ID}.json`,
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
      const { fake, dKey, moduleKeys } = await seedByPath()
      const releaseIndex = fake.hold(dKey)
      const releaseModule = fake.hold(moduleKeys[ARRAY_ID])
      const { pages, render } = recordRender()
      const pending = serveArchive(fake.bucket, req(MODULE_PATH), render)

      // Both reads are in flight while neither has returned.
      await until(() => fake.gets.length === 3)
      assert.deepEqual(fake.gets, [POINTER_KEY, moduleKeys[ARRAY_ID], dKey])
      releaseModule()
      releaseIndex()
      const response = await pending
      assertPublic(response)
      assert.equal(pages[0]?.entry?.id, ARRAY_ID)
      assert.deepEqual(pages[0]?.snippets, {
        "sig:make": "<pre><code>highlighted</code></pre>",
      })
      assert.include(serverTiming(response), "desc=json-by-path")
      assert.sameMembers(timingMetrics(response), MODULE_METRICS)
    })

    test("404s routes missing from the index without waiting for the speculative read", async () => {
      const { fake, datasetDigest } = await seedByPath()
      // An object planted at a non-member's key is never used.
      fake.store.set(
        modulePathKey(datasetDigest, "v4/effect/Planted"),
        JSON.stringify({ document: makeDocument(), snippets: {} }),
      )
      const { pages, render } = recordRender()
      for (const missing of ["Missing", "Planted"]) {
        const key = modulePathKey(datasetDigest, `v4/effect/${missing}`)
        fake.hold(key) // never released
        const response = await serveArchive(
          fake.bucket,
          req(`/docs/v4/api/releases/4.2.0/effect/${missing}`),
          render,
        )
        assert.equal(response?.status, 404, missing)
        assert.include(fake.gets, key)
      }
      // A missing package never speculates past one module key.
      fake.gets.length = 0
      const pkg = await serveArchive(
        fake.bucket,
        req("/docs/v4/api/releases/4.2.0/nope"),
        render,
      )
      assert.equal(pkg?.status, 404)
      assert.isFalse(fake.gets.some(isModuleKey))
      assert.equal(pages.length, 0)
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
        ["tampered", appendSpace],
      ] as const satisfies ReadonlyArray<
        readonly [
          string,
          (store: Map<string, StoredValue>, key: string) => unknown,
        ]
      >) {
        const { fake, moduleKeys } = await seedByPath()
        mutate(fake.store, moduleKeys[ARRAY_ID])
        assertUnavailable(
          await serveArchive(fake.bucket, req(MODULE_PATH), okRender),
          name,
        )
      }
    })

    test("decompresses gzip from the .json.gz key before verifying", async () => {
      const { fake, moduleKeys } = await seedByPath({ gzip: true })
      const { pages, render } = recordRender()
      const response = await serveArchive(
        fake.bucket,
        req(NESTED_MODULE_PATH),
        render,
      )
      assert.equal(response?.status, 200)
      assert.equal(pages[0]?.entry?.id, NESTED_ID)
      assert.include(fake.gets, moduleKeys[NESTED_ID])
      assert.isTrue(moduleKeys[NESTED_ID]?.endsWith(".json.gz"))
      assert.include(serverTiming(response), "desc=gzip-by-path")
    })

    test("index, package, HEAD, and the content-addressed layout never read by-path keys", async () => {
      const { fake } = await seedByPath()
      for (const request of [
        req(INDEX_PATH),
        req(PACKAGE_PATH),
        req(MODULE_PATH, { method: "HEAD" }),
      ]) {
        const response = await serveArchive(fake.bucket, request, okRender)
        assert.equal(response?.status, 200, `${request.method} ${request.url}`)
      }
      assert.isFalse(fake.gets.some(isModuleKey))

      // Pointers without a layout keep reading objects/<digest>.json after the index.
      const legacy = (await seededBucket()).fake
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
      assert.include(serverTiming(response), "desc=json")
      assert.notInclude(serverTiming(response), "by-path")
    })
  })
})
