import * as Effect from "effect/Effect"
import { assert, test, vi } from "vite-plus/test"
import { ARCHIVE_PREFIX } from "../../../src/features/api-reference/archive-data.ts"
import * as Navigation from "../../../src/features/api-reference/release-navigation.ts"
import {
  isJsonArchivesEnabled,
  serve,
  type Bucket,
  type BucketListOptions,
} from "../../../src/features/api-reference/serve.ts"

vi.mock("cloudflare:workers", () => ({ env: {} }))

test("resolves each selector through its own render and streams immutable assets", async () => {
  const current = "a".repeat(64)
  const old = "b".repeat(64)
  const catalog = { current, releases: { "4.2.0": old } }
  const files = new Map([
    ["catalog/v4.json", JSON.stringify(catalog)],
    ["renders/" + current + "/docs/v4/api/effect/Array/index.html", "current"],
    [
      "renders/" + old + "/docs/v4/api/releases/4.2.0/effect/Array/index.html",
      "archive",
    ],
    ["api-assets/app.js", "script"],
  ])
  const bucket: Bucket = {
    get: async (key) => {
      const bytes = files.get(key)
      if (!bytes) {
        return null
      }
      return {
        body: new Response(bytes).body!,
        text: async () => bytes,
        httpEtag: '"test"',
      }
    },
  }
  const request = (path: string, head = false) =>
    Effect.runPromise(serve(bucket, path, head))
  const base = "/docs/v4/api"
  assert.deepEqual(await (await request(base + "/releases.json")).json(), [
    "4.2.0",
  ])
  assert.equal(await (await request(base + "/effect/Array")).text(), "current")
  assert.equal(
    await (await request(base + "/releases/4.2.0/effect/Array")).text(),
    "archive",
  )
  assert.equal(
    (await request(base + "/releases/4.2.0/effect/Array", true)).body,
    null,
  )
  assert.equal(
    (await request(base + "/releases/4.2.1/effect/Array")).status,
    404,
  )
  assert.equal(
    (await request("/api-assets/app.js")).headers.get("content-type"),
    "text/javascript",
  )
  assert.equal((await request("/api-assets/../catalog/v4.json")).status, 404)
  assert.deepEqual(
    await (
      await Effect.runPromise(serve(undefined, base + "/releases.json", false))
    ).json(),
    [],
  )
})

test("distinguishes unavailable storage from an absent release", async () => {
  const bucket: Bucket = {
    get: async () => {
      throw new Error("Offline")
    },
  }
  const error = await Effect.runPromise(
    Effect.flip(serve(bucket, "/docs/v4/api", false)),
  )
  assert.equal(error._tag, "BucketError")
  if (error._tag === "BucketError") {
    assert.equal(error.key, "catalog/v4.json")
  }
})

test("lists only releases in the requested channel in descending semantic order", async () => {
  const versions = [
    "4.2.0-beta.2",
    "3.9.0",
    "4.2.0-beta.10",
    "4.2.0-rc.1",
    "4.2.0",
    "4.10.0",
    "4.2.0-beta",
    "4.2.0-1",
  ]
  const releases = Object.fromEntries(
    versions.map((version) => [version, "c".repeat(64)]),
  )
  const bucket: Bucket = {
    get: async () => ({
      body: new ReadableStream(),
      httpEtag: '"test"',
      text: async () => JSON.stringify({ releases }),
    }),
  }
  const path = "/docs/v4/api/releases.json"
  const response = await Effect.runPromise(serve(bucket, path, false))
  assert.deepEqual(await response.json(), [
    "4.10.0",
    "4.2.0",
    "4.2.0-rc.1",
    "4.2.0-beta.10",
    "4.2.0-beta.2",
    "4.2.0-beta",
    "4.2.0-1",
  ])
  assert.isNull((await Effect.runPromise(serve(bucket, path, true))).body)
})

test("disables JSON release discovery when jsonArchives flag is off", async () => {
  assert.isFalse(isJsonArchivesEnabled())
  const listSpy = vi.fn(async () => ({
    objects: [{ key: `${ARCHIVE_PREFIX}/v4/4.2.0.json` }],
    truncated: false,
  }))
  const bucket: Bucket = {
    get: async (key) =>
      key === "catalog/v4.json"
        ? {
            body: new ReadableStream(),
            httpEtag: '"legacy"',
            text: async () =>
              JSON.stringify({ releases: { "4.1.0": "a".repeat(64) } }),
          }
        : null,
    list: listSpy,
  }

  const defaultRes = await Effect.runPromise(
    serve(bucket, "/docs/v4/api/releases.json", false),
  )
  assert.deepEqual(await defaultRes.json(), ["4.1.0"])

  const explicitOffRes = await Effect.runPromise(
    serve(bucket, "/docs/v4/api/releases.json", false, { jsonArchives: false }),
  )
  assert.deepEqual(await explicitOffRes.json(), ["4.1.0"])
  assert.equal(listSpy.mock.calls.length, 0)
})

test("discovers JSON-only releases when jsonArchives is enabled and supports HEAD", async () => {
  const getSpy = vi.fn(async (_key: string) => null)
  const listCalls: Array<BucketListOptions | undefined> = []
  const bucket: Bucket = {
    get: getSpy,
    list: async (options) => {
      listCalls.push(options)
      if (options?.prefix === `${ARCHIVE_PREFIX}/v4/`) {
        return {
          objects: [{ key: `${ARCHIVE_PREFIX}/v4/4.2.0.json` }],
          truncated: false,
        }
      }
      return { objects: [], truncated: false }
    },
  }

  const v4Get = await Effect.runPromise(
    serve(bucket, "/docs/v4/api/releases.json", false, { jsonArchives: true }),
  )
  assert.equal(v4Get.status, 200)
  assert.equal(v4Get.headers.get("content-type"), "application/json")
  const v4Releases: unknown = await v4Get.json()
  assert.isTrue(Navigation.isReleaseList("v4", v4Releases))
  assert.deepEqual(v4Releases, ["4.2.0"])

  const v4Head = await Effect.runPromise(
    serve(bucket, "/docs/v4/api/releases.json", true, { jsonArchives: true }),
  )
  assert.equal(v4Head.status, 200)
  assert.equal(v4Head.headers.get("content-type"), "application/json")
  assert.isNull(v4Head.body)

  // Channel with no JSON pointers and no legacy catalog returns [].
  const v3Get = await Effect.runPromise(
    serve(bucket, "/docs/v3/api/releases.json", false, { jsonArchives: true }),
  )
  assert.equal(v3Get.status, 200)
  assert.deepEqual(await v3Get.json(), [])

  // Only catalog lookups hit get(); pointer or document JSONs are never fetched.
  assert.deepEqual(
    getSpy.mock.calls.map((call) => call[0]),
    ["catalog/v4.json", "catalog/v4.json", "catalog/v3.json"],
  )
  assert.deepEqual(listCalls, [
    { prefix: `${ARCHIVE_PREFIX}/v4/`, delimiter: "/" },
    { prefix: `${ARCHIVE_PREFIX}/v4/`, delimiter: "/" },
    { prefix: `${ARCHIVE_PREFIX}/v3/`, delimiter: "/" },
  ])
})

test("merges paginated JSON pointers with legacy catalog, validates channel/names, dedupes, and sorts", async () => {
  const renderId = "a".repeat(64)
  const pages = new Map<
    string | undefined,
    {
      readonly objects: Array<{ readonly key: string }>
      readonly truncated: boolean
      readonly cursor?: string
    }
  >([
    [
      undefined,
      {
        objects: [
          { key: `${ARCHIVE_PREFIX}/v4/4.2.0.json` },
          { key: `${ARCHIVE_PREFIX}/v4/3.9.0.json` },
          { key: `${ARCHIVE_PREFIX}/v4/releases.json` },
          { key: `${ARCHIVE_PREFIX}/v4/4.3.0-beta.2.json` },
        ],
        truncated: true,
        cursor: "page-2",
      },
    ],
    [
      "page-2",
      {
        objects: [
          { key: `${ARCHIVE_PREFIX}/v4/4.2.0.json` },
          { key: `${ARCHIVE_PREFIX}/v4/4.3.0-rc.1.json` },
          { key: `${ARCHIVE_PREFIX}/v4/4.10.0.json` },
          { key: `${ARCHIVE_PREFIX}/v4/4.2.0.json.tmp` },
          { key: `${ARCHIVE_PREFIX}/v4/nested/4.9.0.json` },
          { key: `${ARCHIVE_PREFIX}/v4/.json` },
          { key: `${ARCHIVE_PREFIX}/v4/4.02.0.json` },
        ],
        truncated: false,
      },
    ],
  ])

  const getSpy = vi.fn(async (key: string) =>
    key === "catalog/v4.json"
      ? {
          body: new ReadableStream(),
          httpEtag: '"catalog"',
          text: async () =>
            JSON.stringify({
              releases: {
                "4.1.0": renderId,
                "4.2.0": renderId,
                "3.19.0": renderId,
              },
            }),
        }
      : null,
  )
  const listSpy = vi.fn(async (options?: BucketListOptions) => {
    assert.equal(options?.prefix, `${ARCHIVE_PREFIX}/v4/`)
    assert.equal(options?.delimiter, "/")
    return pages.get(options?.cursor) ?? { objects: [], truncated: false }
  })

  const bucket: Bucket = { get: getSpy, list: listSpy }
  const response = await Effect.runPromise(
    serve(bucket, "/docs/v4/api/releases.json", false, { jsonArchives: true }),
  )
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), [
    "4.10.0",
    "4.3.0-rc.1",
    "4.3.0-beta.2",
    "4.2.0",
    "4.1.0",
  ])
  assert.equal(listSpy.mock.calls.length, 2)
  assert.deepEqual(
    getSpy.mock.calls.map((call) => call[0]),
    ["catalog/v4.json"],
  )
})

test("handles missing bucket.list and never lists pointers for non-releases.json routes", async () => {
  const renderId = "b".repeat(64)
  const listSpy = vi.fn(async () => ({ objects: [], truncated: false }))
  const bucketWithoutList: Bucket = {
    get: async (key) =>
      key === "catalog/v4.json"
        ? {
            body: new ReadableStream(),
            httpEtag: '"catalog"',
            text: async () =>
              JSON.stringify({ releases: { "4.1.0": renderId } }),
          }
        : null,
  }
  const res = await Effect.runPromise(
    serve(bucketWithoutList, "/docs/v4/api/releases.json", false, {
      jsonArchives: true,
    }),
  )
  assert.deepEqual(await res.json(), ["4.1.0"])

  const bucketWithList: Bucket = {
    get: async (key) =>
      key === "api-assets/app.js"
        ? {
            body: new Response("js").body!,
            httpEtag: '"js"',
            text: async () => "js",
          }
        : key === "catalog/v4.json"
          ? {
              body: new ReadableStream(),
              httpEtag: '"catalog"',
              text: async () =>
                JSON.stringify({ current: renderId, releases: {} }),
            }
          : key === `renders/${renderId}/docs/v4/api/index.html`
            ? {
                body: new Response("current").body!,
                httpEtag: '"page"',
                text: async () => "current",
              }
            : null,
    list: listSpy,
  }
  assert.equal(
    (
      await Effect.runPromise(
        serve(bucketWithList, "/api-assets/app.js", false, {
          jsonArchives: true,
        }),
      )
    ).status,
    200,
  )
  assert.equal(
    (
      await Effect.runPromise(
        serve(bucketWithList, "/docs/v4/api", false, { jsonArchives: true }),
      )
    ).status,
    200,
  )
  assert.equal(listSpy.mock.calls.length, 0)
})

test("surfaces storage and pagination failures while listing JSON release pointers", async () => {
  const failingListBucket: Bucket = {
    get: async () => null,
    list: async () => {
      throw new Error("R2 list failed")
    },
  }
  const listError = await Effect.runPromise(
    Effect.flip(
      serve(failingListBucket, "/docs/v4/api/releases.json", false, {
        jsonArchives: true,
      }),
    ),
  )
  assert.equal(listError._tag, "BucketError")
  if (listError._tag === "BucketError") {
    assert.equal(listError.key, `${ARCHIVE_PREFIX}/v4/`)
  }

  const missingCursorBucket: Bucket = {
    get: async () => null,
    list: async () => ({
      objects: [{ key: `${ARCHIVE_PREFIX}/v4/4.2.0.json` }],
      truncated: true,
    }),
  }
  const cursorError = await Effect.runPromise(
    Effect.flip(
      serve(missingCursorBucket, "/docs/v4/api/releases.json", false, {
        jsonArchives: true,
      }),
    ),
  )
  assert.equal(cursorError._tag, "BucketError")

  const repeatedCursorBucket: Bucket = {
    get: async () => null,
    list: async () => ({
      objects: [{ key: `${ARCHIVE_PREFIX}/v4/4.2.0.json` }],
      truncated: true,
      cursor: "stuck-cursor",
    }),
  }
  const loopError = await Effect.runPromise(
    Effect.flip(
      serve(repeatedCursorBucket, "/docs/v4/api/releases.json", false, {
        jsonArchives: true,
      }),
    ),
  )
  assert.equal(loopError._tag, "BucketError")
})
