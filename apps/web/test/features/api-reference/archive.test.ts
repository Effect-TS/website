import { assert, describe, test } from "vite-plus/test"
import { parseArchiveRoute } from "../../../src/features/api-reference/archive-data.ts"
import {
  ARCHIVE_CACHE_HEADER,
  MAX_CACHED_HTML_BYTES,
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
  failPut?: ((key: string) => boolean) | undefined
  withArrayBuffer?: boolean | undefined
}

function createFakeBucket(
  initial: ReadonlyArray<readonly [string, string]> = [],
  options?: { readonly withArrayBuffer?: boolean },
): FakeBucketController {
  const store = new Map<string, string>(initial)
  const gets: Array<string> = []
  const puts: Array<string> = []
  const controller: FakeBucketController = {
    store,
    gets,
    puts,
    withArrayBuffer: options?.withArrayBuffer ?? false,
    bucket: {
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
          ...(controller.withArrayBuffer
            ? {
                arrayBuffer: async () => {
                  const bytes = new TextEncoder().encode(value)
                  return bytes.buffer.slice(
                    bytes.byteOffset,
                    bytes.byteOffset + bytes.byteLength,
                  )
                },
              }
            : {}),
        }
      },
      async put(key: string, value: string): Promise<void> {
        puts.push(key)
        if (controller.failPut?.(key)) {
          throw new Error(`Simulated R2 put failure for ${key}`)
        }
        store.set(key, value)
      },
    },
  }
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

const MODULE_PATH = "/docs/v4/api/releases/4.2.0/effect/Array"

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
      req("/docs/v4/api/releases/4.2.0", { method: "POST" }),
    ]) {
      assert.isUndefined(
        await serveArchive(fake.bucket, request, "rev-1", render),
      )
    }
    assert.equal(fake.gets.length, 0)

    // Absent release pointer falls back to existing HTML path.
    assert.isUndefined(
      await serveArchive(
        fake.bucket,
        req("/docs/v4/api/releases/4.9.9/effect/Array"),
        "rev-1",
        render,
      ),
    )
    assert.deepEqual(fake.gets, ["archive/v1/v4/4.9.9.json"])

    // Missing bucket falls back cleanly.
    assert.isUndefined(
      await serveArchive(undefined, req(MODULE_PATH), "rev-1", render),
    )
    assert.equal(renders, 0)
  })

  test("validates archive routes and returns 404 without hitting R2 or render", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    let renders = 0
    const render = async () => {
      renders += 1
      return htmlResponse("<html>ok</html>")
    }

    const invalidPaths = [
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
    ]
    for (const path of invalidPaths) {
      const response = await serveArchive(
        fake.bucket,
        req(path),
        "rev-1",
        render,
      )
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

  test("renders index, package, and module pages with resolved links and rejects unknown members with 404", async () => {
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

    const indexRes = await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.2.0"),
      "rev-1",
      render,
    )
    assert.equal(indexRes?.status, 200)
    assert.equal(await indexRes?.text(), "<html><body>index</body></html>")
    assert.equal(indexRes?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(indexRes?.headers.get("cache-control"), "public, max-age=60")
    assert.equal(indexRes?.headers.get("x-robots-tag"), "noindex")
    assert.equal(seenPages[0]?.entries.length, 2)
    assert.isUndefined(seenPages[0]?.packageSlug)
    assert.isUndefined(seenPages[0]?.entry)
    assert.isFalse(fake.gets.some((k) => k.startsWith("archive/v1/objects/")))

    const pkgRes = await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.2.0/effect"),
      "rev-1",
      render,
    )
    assert.equal(pkgRes?.status, 200)
    assert.equal(
      await pkgRes?.text(),
      "<html><body>package:effect</body></html>",
    )
    assert.equal(seenPages[1]?.packageSlug, "effect")
    assert.isUndefined(seenPages[1]?.entry)
    assert.isFalse(fake.gets.some((k) => k.startsWith("archive/v1/objects/")))

    const modRes = await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.2.0/effect/unstable/http/HttpClient"),
      "rev-1",
      render,
    )
    assert.equal(modRes?.status, 200)
    assert.equal(
      await modRes?.text(),
      "<html><body>module:v4/effect/unstable/http/HttpClient</body></html>",
    )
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
        (await serveArchive(fake.bucket, req(missing), "rev-1", render))
          ?.status,
        404,
        missing,
      )
    }
    assert.equal(seenPages.length, 3)
  })

  test("reuses rendered public HTML globally with HIT/MISS diagnostics, preserves headers, and invalidates by revision, dataset, and release", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store, { release: "4.2.0" })
    await seedArchiveRelease(fake.store, { release: "4.3.0" })
    let renders = 0
    const render = async (page: ArchivePage) => {
      renders += 1
      return htmlResponse(
        `<html>render-${renders}:${page.release}:${page.entry?.id ?? "root"}</html>`,
        {
          "cache-control": "public, max-age=120",
          "content-security-policy": "default-src 'self'",
          etag: `"etag-${renders}"`,
          vary: "Accept-Encoding",
        },
      )
    }

    const first = await serveArchive(
      fake.bucket,
      req(MODULE_PATH),
      "rev-1",
      render,
    )
    assert.equal(first?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(first?.headers.get("cache-control"), "public, max-age=120")
    assert.equal(
      first?.headers.get("content-security-policy"),
      "default-src 'self'",
    )
    assert.equal(first?.headers.get("etag"), '"etag-1"')
    assert.equal(first?.headers.get("vary"), "Accept-Encoding")
    assert.equal(
      await first?.text(),
      "<html>render-1:4.2.0:v4/effect/Array</html>",
    )
    assert.equal(fake.puts.length, 1)

    // Trailing slash maps to same canonical page and hits without loading dataset/object
    fake.gets.length = 0
    const second = await serveArchive(
      fake.bucket,
      req(`${MODULE_PATH}/`),
      "rev-1",
      render,
    )
    assert.equal(second?.headers.get(ARCHIVE_CACHE_HEADER), "HIT")
    assert.equal(second?.headers.get("etag"), '"etag-1"')
    assert.equal(
      await second?.text(),
      "<html>render-1:4.2.0:v4/effect/Array</html>",
    )
    assert.equal(renders, 1)
    assert.equal(fake.gets.length, 2)

    // Different release -> MISS
    const otherRelease = await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.3.0/effect/Array"),
      "rev-1",
      render,
    )
    assert.equal(otherRelease?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(
      await otherRelease?.text(),
      "<html>render-2:4.3.0:v4/effect/Array</html>",
    )

    // New websiteRevision (with slash -> hashed segment) -> MISS then HIT
    const newRev = await serveArchive(
      fake.bucket,
      req(MODULE_PATH),
      "rev-2/with-slash",
      render,
    )
    assert.equal(newRev?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    const newRevHit = await serveArchive(
      fake.bucket,
      req(MODULE_PATH),
      "rev-2/with-slash",
      render,
    )
    assert.equal(newRevHit?.headers.get(ARCHIVE_CACHE_HEADER), "HIT")
    assert.equal(renders, 3)

    // New dataset pointer for same release -> MISS
    await seedArchiveRelease(fake.store, {
      release: "4.2.0",
      entries: [makeEntry({ revision: REVISION_B })],
    })
    const newDataset = await serveArchive(
      fake.bucket,
      req(MODULE_PATH),
      "rev-2/with-slash",
      render,
    )
    assert.equal(newDataset?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(renders, 4)
  })

  test("answers cold HEAD requests from validated route membership without rendering or caching, and serves warm HEAD hits from R2", async () => {
    const fake = createFakeBucket()
    const { datasetDigest } = await seedArchiveRelease(fake.store)
    let renders = 0
    const render = async () => {
      renders += 1
      return htmlResponse("<html>head-body</html>", { "x-custom": "kept" })
    }

    for (const path of [
      "/docs/v4/api/releases/4.2.0",
      "/docs/v4/api/releases/4.2.0/effect",
      MODULE_PATH,
      "/docs/v4/api/releases/4.2.0/effect/unstable/http/HttpClient",
    ]) {
      fake.gets.length = 0
      const headMiss = await serveArchive(
        fake.bucket,
        req(path, { method: "HEAD" }),
        "rev-1",
        render,
      )
      assert.equal(headMiss?.status, 200, path)
      assert.isNull(headMiss?.body, path)
      assert.equal(headMiss?.headers.get(ARCHIVE_CACHE_HEADER), "MISS", path)
      assert.equal(
        headMiss?.headers.get("content-type"),
        "text/html; charset=utf-8",
        path,
      )
      assert.equal(
        headMiss?.headers.get("cache-control"),
        "public, max-age=60",
        path,
      )
      assert.isFalse(fake.gets.some((k) => k.startsWith("archive/v1/objects/")))
    }
    assert.equal(fake.puts.length, 0)
    assert.equal(renders, 0)

    for (const missingPath of [
      "/docs/v4/api/releases/4.2.0/does-not-exist",
      "/docs/v4/api/releases/4.2.0/effect/Missing",
    ]) {
      const headMissing = await serveArchive(
        fake.bucket,
        req(missingPath, { method: "HEAD" }),
        "rev-1",
        render,
      )
      assert.equal(headMissing?.status, 404, missingPath)
      assert.isNull(headMissing?.body, missingPath)
    }

    // GET populates cache, then warm HEAD serves cached headers without dataset or render
    await serveArchive(fake.bucket, req(MODULE_PATH), "rev-1", render)
    fake.gets.length = 0
    const headHit = await serveArchive(
      fake.bucket,
      req(MODULE_PATH, { method: "HEAD" }),
      "rev-1",
      render,
    )
    assert.equal(headHit?.status, 200)
    assert.isNull(headHit?.body)
    assert.equal(headHit?.headers.get(ARCHIVE_CACHE_HEADER), "HIT")
    assert.equal(headHit?.headers.get("x-custom"), "kept")
    assert.equal(renders, 1)
    assert.equal(fake.gets.length, 2)

    // HEAD with auth cookie bypasses cache but still answers without render
    const headAuth = await serveArchive(
      fake.bucket,
      req(MODULE_PATH, {
        method: "HEAD",
        headers: { cookie: "session=secret" },
      }),
      "rev-1",
      render,
    )
    assert.equal(headAuth?.status, 200)
    assert.equal(headAuth?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.isNull(headAuth?.headers.get("cache-control"))
    assert.equal(renders, 1)

    // Corrupt dataset fails closed with 503 on cold HEAD
    const dKey = `archive/v1/datasets/${datasetDigest}.json`
    fake.store.set(dKey, fake.store.get(dKey)! + " ")
    const headCorrupt = await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.2.0/effect/unstable/http/HttpClient", {
        method: "HEAD",
      }),
      "rev-1",
      render,
    )
    assert.equal(headCorrupt?.status, 503)
    assert.equal(headCorrupt?.headers.get("cache-control"), "no-store")
    assert.equal(renders, 1)
  })

  test("caches large HTML pages up to 10 MiB and streams larger bodies with bounded buffering and safe error handling", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    assert.equal(MAX_CACHED_HTML_BYTES, 10 * 1024 * 1024)
    const MiB = 1024 * 1024

    // 1. Representative 9,070,057-byte HTML page (measured Schema SSR size) caches and hits
    {
      const largeHtml =
        "<html>" + "a".repeat(9_070_057 - "<html></html>".length) + "</html>"
      let renders = 0
      const render = async () => {
        renders += 1
        return htmlResponse(largeHtml)
      }
      const first = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-large-1",
        render,
      )
      assert.equal(first?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
      assert.equal(await first?.text(), largeHtml)
      const second = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-large-1",
        render,
      )
      assert.equal(second?.headers.get(ARCHIVE_CACHE_HEADER), "HIT")
      assert.equal(await second?.text(), largeHtml)
      assert.equal(renders, 1)
    }

    // 2. Exact 10 MiB boundary with split 4-byte UTF-8 emoji caches cleanly
    {
      const prefix = new TextEncoder().encode("<html>🚀")
      const suffix = new TextEncoder().encode("</html>")
      const full = new Uint8Array(MAX_CACHED_HTML_BYTES)
      full.set(prefix, 0)
      full.fill(0x78, prefix.byteLength, full.byteLength - suffix.byteLength)
      full.set(suffix, full.byteLength - suffix.byteLength)
      const splitChunks = [
        full.subarray(0, 8),
        full.subarray(8, 5 * MiB),
        full.subarray(5 * MiB),
      ]
      const expectedHtml = new TextDecoder("utf-8").decode(full)
      let renders = 0
      const render = async () => {
        renders += 1
        let idx = 0
        return htmlResponse(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (idx < splitChunks.length)
                controller.enqueue(splitChunks[idx++])
              else controller.close()
            },
          }),
        )
      }
      const first = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-exact-10m",
        render,
      )
      assert.equal(first?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
      assert.equal(await first?.text(), expectedHtml)
      const second = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-exact-10m",
        render,
      )
      assert.equal(second?.headers.get(ARCHIVE_CACHE_HEADER), "HIT")
      assert.equal(await second?.text(), expectedHtml)
      assert.equal(renders, 1)
    }

    // 3. Body > 10 MiB WITHOUT Content-Length stops buffering at cap and streams remainder
    {
      let pulled = 0
      const putsBefore = fake.puts.length
      const expectedParts: Array<string> = []
      const res = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-overflow-no-cl",
        async () =>
          htmlResponse(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  if (pulled >= 14) return controller.close()
                  const text = String.fromCharCode(65 + pulled).repeat(MiB)
                  expectedParts.push(text)
                  pulled += 1
                  controller.enqueue(new TextEncoder().encode(text))
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      )
      assert.equal(res?.status, 200)
      assert.equal(res?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
      assert.equal(pulled, 11)
      assert.equal(fake.puts.length, putsBefore)
      assert.equal(await res?.text(), expectedParts.join(""))
      assert.equal(pulled, 14)
      assert.equal(fake.puts.length, putsBefore)
    }

    // 4. Body > 10 MiB WITH Content-Length bypasses buffering completely (0 pulls before return)
    {
      let pulled = 0
      const putsBefore = fake.puts.length
      const res = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-overflow-with-cl",
        async () =>
          htmlResponse(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  if (pulled >= 11) return controller.close()
                  pulled += 1
                  controller.enqueue(new Uint8Array(MiB).fill(0x61))
                },
              },
              { highWaterMark: 0 },
            ),
            { "content-length": String(11 * MiB) },
          ),
      )
      assert.equal(res?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
      assert.equal(pulled, 0)
      assert.equal((await res?.arrayBuffer())?.byteLength, 11 * MiB)
      assert.equal(fake.puts.length, putsBefore)
    }

    // 5. Cancelling an overflow stream cancels upstream
    {
      let pulled = 0
      let cancelled = false
      const res = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-overflow-cancel",
        async () =>
          htmlResponse(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  pulled += 1
                  controller.enqueue(new Uint8Array(MiB).fill(0x62))
                },
                cancel() {
                  cancelled = true
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      )
      assert.equal(pulled, 11)
      await res?.body?.cancel("client aborted")
      assert.isTrue(cancelled)
    }

    // 6. Stream failure BEFORE cap -> 503, not cached
    {
      const putsBefore = fake.puts.length
      let count = 0
      const res = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-fail-before-cap",
        async () =>
          htmlResponse(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (count++ === 0) {
                  controller.enqueue(new TextEncoder().encode("<html>partial"))
                } else {
                  controller.error(new Error("upstream body failed"))
                }
              },
            }),
          ),
      )
      assert.equal(res?.status, 503)
      assert.equal(res?.headers.get("cache-control"), "no-store")
      assert.equal(fake.puts.length, putsBefore)
    }

    // 7. Stream failure AFTER cap surfaces error to body reader and never caches
    {
      let pulled = 0
      const putsBefore = fake.puts.length
      const res = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-fail-after-cap",
        async () =>
          htmlResponse(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (pulled >= 12) {
                  controller.error(new Error("late stream failure"))
                } else {
                  pulled += 1
                  controller.enqueue(new Uint8Array(MiB).fill(0x63))
                }
              },
            }),
          ),
      )
      assert.equal(res?.status, 200)
      let caught: unknown
      try {
        await res?.text()
      } catch (error) {
        caught = error
      }
      assert.instanceOf(caught, Error)
      assert.equal(caught.message, "late stream failure")
      assert.equal(fake.puts.length, putsBefore)
    }

    // 8. Empty 200 HTML body is not written to R2
    {
      const putsBefore = fake.puts.length
      const res = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-empty-body",
        async () => htmlResponse(""),
      )
      assert.equal(res?.status, 200)
      assert.equal(res?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
      assert.equal(await res?.text(), "")
      assert.equal(fake.puts.length, putsBefore)
    }
  })

  test("allows PostHog-only cookie requests to read public cache entries without ever populating cache, and bypasses auth, unknown, mixed, and malformed cookies", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    let renders = 0
    const render = async () => {
      renders += 1
      return htmlResponse(`<html>render-${renders}</html>`, {
        "cache-control": "public, max-age=120",
      })
    }

    const posthogCookie =
      "ph_phc_AbC123_xyz-9_posthog=%7B%22distinct_id%22%3A%220194%22%7D"

    // 1. Cold cache + PostHog-only cookie: MISS, renders, NEVER populates R2
    for (const expectedRender of [1, 2]) {
      const res = await serveArchive(
        fake.bucket,
        req(MODULE_PATH, { headers: { cookie: posthogCookie } }),
        "rev-cookie",
        render,
      )
      assert.equal(res?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
      assert.equal(await res?.text(), `<html>render-${expectedRender}</html>`)
      assert.equal(fake.puts.length, 0)
    }

    // 2. Cookie-less public GET populates cache
    const populate = await serveArchive(
      fake.bucket,
      req(MODULE_PATH),
      "rev-cookie",
      render,
    )
    assert.equal(populate?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(await populate?.text(), "<html>render-3</html>")
    assert.equal(fake.puts.length, 1)

    // 3. Warm cache + PostHog-only cookie variants & HEAD -> HIT without render
    for (const cookie of [
      posthogCookie,
      `${posthogCookie}; ph_secondToken_posthog=abc123`,
      "ph_phc_abc_posthog=",
      'ph_phc_abc_posthog="quoted-value"',
    ]) {
      const hit = await serveArchive(
        fake.bucket,
        req(MODULE_PATH, { headers: { cookie } }),
        "rev-cookie",
        render,
      )
      assert.equal(hit?.headers.get(ARCHIVE_CACHE_HEADER), "HIT", cookie)
      assert.equal(await hit?.text(), "<html>render-3</html>", cookie)
    }
    const phHeadHit = await serveArchive(
      fake.bucket,
      req(MODULE_PATH, { method: "HEAD", headers: { cookie: posthogCookie } }),
      "rev-cookie",
      render,
    )
    assert.equal(phHeadHit?.headers.get(ARCHIVE_CACHE_HEADER), "HIT")
    assert.isNull(phHeadHit?.body)
    assert.equal(renders, 3)

    // 4. Warm cache + auth, unknown, mixed, near-miss, malformed cookies, query, headers -> bypass
    const multiCookieHeaders = new Headers()
    multiCookieHeaders.append("cookie", posthogCookie)
    multiCookieHeaders.append("cookie", "session=secret")

    const bypassCases: ReadonlyArray<
      readonly [name: string, path: string, headers: HeadersInit]
    > = [
      ["unknown cookie", MODULE_PATH, { cookie: "theme=dark" }],
      ["auth cookie", MODULE_PATH, { cookie: "session=secret" }],
      [
        "mixed PostHog + auth",
        MODULE_PATH,
        { cookie: `${posthogCookie}; session=secret` },
      ],
      [
        "mixed unknown + PostHog",
        MODULE_PATH,
        { cookie: `theme=dark; ${posthogCookie}` },
      ],
      [
        "mixed PostHog + unknown + PostHog",
        MODULE_PATH,
        { cookie: "ph_a_posthog=1; other=2; ph_b_posthog=3" },
      ],
      ["Authorization header", MODULE_PATH, { authorization: "Bearer secret" }],
      [
        "PostHog + Authorization",
        MODULE_PATH,
        { cookie: posthogCookie, authorization: "Bearer secret" },
      ],
      ["query string", `${MODULE_PATH}?variant=1`, {}],
      [
        "PostHog + query string",
        `${MODULE_PATH}?variant=1`,
        { cookie: posthogCookie },
      ],
      ["Cache-Control no-store", MODULE_PATH, { "cache-control": "no-store" }],
      [
        "PostHog + Cache-Control no-store",
        MODULE_PATH,
        { cookie: posthogCookie, "cache-control": "no-store" },
      ],
      ["non-HTML Accept", MODULE_PATH, { accept: "application/json" }],
      [
        "PostHog + non-HTML Accept",
        MODULE_PATH,
        { cookie: posthogCookie, accept: "application/json" },
      ],
      ["empty token ph__posthog", MODULE_PATH, { cookie: "ph__posthog=1" }],
      [
        "PostHog flags suffix",
        MODULE_PATH,
        { cookie: "ph_abc_posthog__flags=1" },
      ],
      [
        "PostHog extra suffix",
        MODULE_PATH,
        { cookie: "ph_abc_posthog_extra=1" },
      ],
      [
        "wrong case PH_abc_POSTHOG",
        MODULE_PATH,
        { cookie: "PH_abc_POSTHOG=1" },
      ],
      ["empty Cookie header", MODULE_PATH, { cookie: "" }],
      ["malformed without equals", MODULE_PATH, { cookie: "ph_abc_posthog" }],
      ["trailing semicolon", MODULE_PATH, { cookie: "ph_abc_posthog=1; " }],
      ["comma-joined multiple Cookie headers", MODULE_PATH, multiCookieHeaders],
    ]
    for (const [name, path, headers] of bypassCases) {
      const before = renders
      const res = await serveArchive(
        fake.bucket,
        req(path, { headers }),
        "rev-cookie",
        render,
      )
      assert.equal(res?.headers.get(ARCHIVE_CACHE_HEADER), "MISS", name)
      assert.equal(await res?.text(), `<html>render-${before + 1}</html>`, name)
    }
    assert.equal(fake.puts.length, 1)

    // 5. Corrupt R2 entry + PostHog-only GET falls back to render without overwriting R2
    fake.store.set(fake.puts[0], "{corrupt json")
    const beforeCorrupt = renders
    const phCorrupt = await serveArchive(
      fake.bucket,
      req(MODULE_PATH, { headers: { cookie: posthogCookie } }),
      "rev-cookie",
      render,
    )
    assert.equal(phCorrupt?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(
      await phCorrupt?.text(),
      `<html>render-${beforeCorrupt + 1}</html>`,
    )
    assert.equal(fake.puts.length, 1)
  })

  test("does not cache errors, cookies, personalized, non-HTML, or unkeyed variant responses", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    let renders = 0

    const nonCacheableCases: ReadonlyArray<
      readonly [name: string, headers: Record<string, string>, status?: number]
    > = [
      ["500 error", { "content-type": "text/html" }, 500],
      ["404 response", { "content-type": "text/html" }, 404],
      [
        "302 redirect",
        { location: "/docs/v4/api", "content-type": "text/html" },
        302,
      ],
      ["non-HTML content-type", { "content-type": "application/json" }],
      [
        "Set-Cookie header",
        {
          "content-type": "text/html",
          "set-cookie": "session=abc; Path=/; HttpOnly",
        },
      ],
      [
        "Cache-Control private",
        { "content-type": "text/html", "cache-control": "private, max-age=60" },
      ],
      [
        "Cache-Control no-store",
        { "content-type": "text/html", "cache-control": "no-store" },
      ],
      [
        "Cache-Control no-cache",
        { "content-type": "text/html", "cache-control": "public, no-cache" },
      ],
      [
        "Cache-Control max-age=0",
        { "content-type": "text/html", "cache-control": "public, max-age=0" },
      ],
      [
        "Cache-Control s-maxage=0",
        {
          "content-type": "text/html",
          "cache-control": "public, max-age=60, s-maxage=0",
        },
      ],
      ["Pragma no-cache", { "content-type": "text/html", pragma: "no-cache" }],
      ["Vary *", { "content-type": "text/html", vary: "*" }],
      [
        "Vary Accept-Language",
        {
          "content-type": "text/html",
          vary: "Accept-Encoding, Accept-Language",
        },
      ],
      ["Vary Cookie", { "content-type": "text/html", vary: "Cookie" }],
      [
        "Content-Encoding compressed",
        { "content-type": "text/html", "content-encoding": "gzip" },
      ],
    ]

    for (const [name, headers, status = 200] of nonCacheableCases) {
      const response = await serveArchive(
        fake.bucket,
        req(MODULE_PATH),
        "rev-1",
        async () => {
          renders += 1
          return new Response(status === 302 ? null : `<html>${name}</html>`, {
            status,
            headers,
          })
        },
      )
      assert.equal(response?.headers.get(ARCHIVE_CACHE_HEADER), "MISS", name)
      if (name === "Set-Cookie header") {
        assert.equal(
          response?.headers.get("set-cookie"),
          "session=abc; Path=/; HttpOnly",
        )
      }
    }
    assert.equal(renders, nonCacheableCases.length)
    assert.equal(fake.puts.length, 0)

    // s-maxage > 0 overrides max-age=0 for shared cache and IS cached
    const sMaxAge = await serveArchive(
      fake.bucket,
      req(MODULE_PATH),
      "rev-1",
      async () =>
        htmlResponse("<html>shared-ok</html>", {
          "cache-control": "public, max-age=0, s-maxage=300",
        }),
    )
    assert.equal(sMaxAge?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(fake.puts.length, 1)
  })

  test("treats R2 cache write failures and corrupt cached HTML entries as nonfatal", async () => {
    const fake = createFakeBucket()
    await seedArchiveRelease(fake.store)
    fake.failPut = () => true
    let renders = 0
    const render = async () => {
      renders += 1
      return htmlResponse(`<html>ok-${renders}</html>`)
    }

    const res = await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.2.0"),
      "rev-1",
      render,
    )
    assert.equal(res?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(await res?.text(), "<html>ok-1</html>")

    // Poison cached entry with disallowed Set-Cookie header -> ignored and re-rendered
    fake.failPut = undefined
    await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.2.0"),
      "rev-1",
      render,
    )
    fake.store.set(
      fake.puts.at(-1)!,
      JSON.stringify({
        format: 1,
        headers: [
          ["content-type", "text/html"],
          ["set-cookie", "evil=1"],
        ],
        html: "<html>poisoned</html>",
      }),
    )
    const recovered = await serveArchive(
      fake.bucket,
      req("/docs/v4/api/releases/4.2.0"),
      "rev-1",
      render,
    )
    assert.equal(recovered?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(await recovered?.text(), "<html>ok-3</html>")
    assert.isNull(recovered?.headers.get("set-cookie"))

    // Read-only bucket without put() still serves rendered HTML cleanly
    const readOnlyRes = await serveArchive(
      { get: fake.bucket.get },
      req("/docs/v4/api/releases/4.2.0/effect"),
      "rev-1",
      render,
    )
    assert.equal(readOnlyRes?.status, 200)
    assert.equal(readOnlyRes?.headers.get(ARCHIVE_CACHE_HEADER), "MISS")
    assert.equal(await readOnlyRes?.text(), "<html>ok-4</html>")
  })

  test("returns 503 on storage errors, schema errors, hash mismatches, missing referenced objects, render throws, and empty websiteRevision", async () => {
    const noopRender = async () => htmlResponse("<html>ok</html>")
    const expect503 = async (
      bucket: ArchiveBucket,
      path = "/docs/v4/api/releases/4.2.0",
      revision = "rev-1",
      render: () => Promise<Response> = noopRender,
    ) => {
      const res = await serveArchive(bucket, req(path), revision, render)
      assert.equal(res?.status, 503, path)
      assert.equal(res?.headers.get("cache-control"), "no-store", path)
    }

    const seedRaw = (
      store: Map<string, string>,
      dataset: object,
      pointerRelease = "4.2.0",
    ) => {
      const datasetJson = JSON.stringify(dataset)
      const datasetDigest = sha256(datasetJson)
      store.set(`archive/v1/datasets/${datasetDigest}.json`, datasetJson)
      store.set(
        `archive/v1/v4/${pointerRelease}.json`,
        JSON.stringify({ format: 1, dataset: datasetDigest }),
      )
    }

    // 1. Storage error on release pointer
    {
      const fake = createFakeBucket()
      fake.failGet = () => true
      await expect503(fake.bucket)
    }
    // 2. Corrupt release pointer
    {
      const fake = createFakeBucket([
        [
          "archive/v1/v4/4.2.0.json",
          JSON.stringify({ format: 2, dataset: "bad" }),
        ],
      ])
      await expect503(fake.bucket)
    }
    // 3. Empty websiteRevision when pointer exists
    {
      const fake = createFakeBucket()
      await seedArchiveRelease(fake.store)
      await expect503(fake.bucket, "/docs/v4/api/releases/4.2.0", "   ")
    }
    // 4. Missing dataset file
    {
      const fake = createFakeBucket()
      const { datasetDigest } = await seedArchiveRelease(fake.store)
      fake.store.delete(`archive/v1/datasets/${datasetDigest}.json`)
      await expect503(fake.bucket)
    }
    // 5. Dataset SHA-256 mismatch
    {
      const fake = createFakeBucket()
      const { datasetDigest } = await seedArchiveRelease(fake.store)
      const key = `archive/v1/datasets/${datasetDigest}.json`
      fake.store.set(key, fake.store.get(key)! + " ")
      await expect503(fake.bucket)
    }
    // 6. Dataset channel/release mismatch with valid SHA-256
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
      await expect503(fake.bucket)
    }
    // 7. Dataset with missing object mapping
    {
      const fake = createFakeBucket()
      seedRaw(fake.store, {
        format: 1,
        channel: "v4",
        release: "4.2.0",
        entries: [makeEntry()],
        objects: {},
      })
      await expect503(fake.bucket)
    }
    // 8. Missing module object
    {
      const fake = createFakeBucket()
      const { objects } = await seedArchiveRelease(fake.store)
      fake.store.delete(`archive/v1/objects/${objects["v4/effect/Array"]}.json`)
      await expect503(fake.bucket, MODULE_PATH)
    }
    // 9. Module object SHA-256 mismatch
    {
      const fake = createFakeBucket()
      const { objects } = await seedArchiveRelease(fake.store)
      const key = `archive/v1/objects/${objects["v4/effect/Array"]}.json`
      fake.store.set(key, fake.store.get(key)! + " ")
      await expect503(fake.bucket, MODULE_PATH)
    }
    // 10. Module object schema invalid with valid SHA-256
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
      await expect503(fake.bucket, MODULE_PATH)
    }
    // 11. render throws -> 503, not cached
    {
      const fake = createFakeBucket()
      await seedArchiveRelease(fake.store)
      await expect503(fake.bucket, MODULE_PATH, "rev-1", async () => {
        throw new Error("render boom")
      })
      assert.equal(fake.puts.length, 0)
    }
  })
})
