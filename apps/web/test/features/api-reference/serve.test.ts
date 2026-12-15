import * as Effect from "effect/Effect"
import { assert, test, vi } from "vite-plus/test"
import {
  serve,
  type Bucket,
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
