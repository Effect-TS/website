import * as NodeServices from "@effect/platform-node/NodeServices"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Latch from "effect/Latch"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Redacted from "effect/Redacted"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as TestClock from "effect/testing/TestClock"
import { seedArchiveRelease } from "../features/api-reference/archive-test-helpers.ts"
import { serveArchive } from "../../src/features/api-reference/archive.ts"
import { datasetKey } from "../../src/features/api-reference/archive-data.ts"
import { gzipSync } from "node:zlib"
import { dirname } from "node:path"
import { assert, describe, test } from "vite-plus/test"
import {
  loadSeedConfig,
  seedPreviewArchive,
  uploadArchive,
} from "../../scripts/seed-preview-archive.ts"
import {
  PREVIEW_JSON_ARCHIVE_BRANCH,
  PREVIEW_JSON_ARCHIVE_EVENT,
  PREVIEW_JSON_ARCHIVE_RELEASE,
} from "../../src/features/api-reference/preview-json-archive.ts"

const CF_TOKEN = "cf-secret-token-never-leak"
const GH_TOKEN = "gh-secret-token-never-leak"
const ACCOUNT_ID = "acct_0123456789abcdef"
const BUCKET = "effect-website-api-pr-1638"
const DATASET_KEY = `archive/v1/datasets/${"b".repeat(64)}.json`
const POINTER_KEY = `archive/v1/v4/${PREVIEW_JSON_ARCHIVE_RELEASE}.json`
const CFG = {
  cloudflareApiToken: Redacted.make(CF_TOKEN),
  cloudflareAccountId: ACCOUNT_ID,
  bucket: BUCKET,
}
const MIN_FILES = {
  "a.json": "{}",
  [DATASET_KEY]: "{}",
  [POINTER_KEY]: JSON.stringify({ format: 1, dataset: "b".repeat(64) }),
}

const env = (overrides: Record<string, string | undefined> = {}) =>
  Object.fromEntries(
    Object.entries({
      CLOUDFLARE_API_TOKEN: CF_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      GITHUB_TOKEN: GH_TOKEN,
      PULL_REQUEST: "1638",
      STAGE: "pr-1638",
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PREVIEW_ARCHIVE_BUCKET: BUCKET,
      ...overrides,
    }).filter((e): e is [string, string] => e[1] !== undefined),
  )

const res = (
  req: Parameters<typeof HttpClientResponse.fromWeb>[0],
  status = 200,
  body = "{}",
  headers?: HeadersInit,
) =>
  HttpClientResponse.fromWeb(
    req,
    new Response(body, headers ? { status, headers } : { status }),
  )

const keyOf = (url: URL) =>
  decodeURIComponent(url.pathname.slice(url.pathname.indexOf("/objects/") + 9))

const tick = () => Effect.promise(() => new Promise((r) => setTimeout(r, 10)))

const runUpload = (
  files: Readonly<Record<string, string>>,
  http: HttpClient.HttpClient,
  drive?: () => Effect.Effect<void>,
  indexKey = DATASET_KEY,
) =>
  Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "seed-test-" })
        for (const [key, content] of Object.entries(files)) {
          const full = path.join(dir, key)
          yield* fs.makeDirectory(path.dirname(full), { recursive: true })
          yield* fs.writeFileString(full, content)
        }
        const op = uploadArchive(CFG, dir, indexKey, POINTER_KEY)
        if (!drive) return yield* op
        const fiber = yield* Effect.forkChild(op)
        yield* drive()
        return yield* Fiber.join(fiber)
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          drive ? TestClock.layer() : Layer.empty,
          Layer.succeed(HttpClient.HttpClient, http),
        ),
      ),
    ),
  )

describe("seed-preview-archive", () => {
  test("accepts valid preview env and refuses non-preview/invalid config without leaking secrets", async () => {
    const run = (e: Record<string, string>) =>
      Effect.runPromiseExit(
        loadSeedConfig().pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(e))),
        ),
      )

    const ok = await run(env())
    assert.isTrue(Exit.isSuccess(ok))

    for (const overrides of [
      { STAGE: "prod" },
      { STAGE: "pr-999" },
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_HEAD_REF: "main" },
      { PREVIEW_ARCHIVE_BUCKET: "effect-website-api-reference" },
      { PREVIEW_ARCHIVE_BUCKET: "effect-website-api-pr-999" },
      { PULL_REQUEST: "01638" },
      { CLOUDFLARE_API_TOKEN: "  " },
      { GITHUB_TOKEN: undefined },
      { CLOUDFLARE_ACCOUNT_ID: "../evil" },
    ]) {
      const exit = await run(env(overrides))
      assert.isTrue(Exit.isFailure(exit))
      assert.isFalse(String(exit).includes(CF_TOKEN))
      assert.isFalse(String(exit).includes(GH_TOKEN))
    }
  })

  test("uploads immutable objects with bounded concurrency, then dataset index, then pointer", async () => {
    const uploaded: Array<string> = []
    let inFlight = 0
    let maxInFlight = 0
    const files: Record<string, string> = {
      "api-assets/ec.css": "body{}",
      ...Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `archive/v1/objects/${i}.json`,
          "{}",
        ]),
      ),
      [DATASET_KEY]: "{}",
      [POINTER_KEY]: JSON.stringify({ format: 1, dataset: "b".repeat(64) }),
    }
    const exit = await runUpload(
      files,
      HttpClient.make((req, url) =>
        Effect.gen(function* () {
          maxInFlight = Math.max(maxInFlight, ++inFlight)
          yield* Effect.sleep("5 millis")
          assert.strictEqual(req.method, "PUT")
          assert.strictEqual(req.headers["authorization"], `Bearer ${CF_TOKEN}`)
          uploaded.push(keyOf(url))
          inFlight--
          return res(req)
        }),
      ),
    )

    assert.isTrue(Exit.isSuccess(exit))
    assert.isAtMost(maxInFlight, 8)
    assert.strictEqual(uploaded.at(-2), DATASET_KEY + ".gz")
    assert.strictEqual(uploaded.at(-1), POINTER_KEY)
  })

  test("serves a compressed upload and verifies the digest after decompression", async () => {
    const files = new Map<string, string>()
    const { datasetDigest } = await seedArchiveRelease(files)
    const uploaded = new Map<string, Uint8Array<ArrayBuffer>>()
    const result = await runUpload(
      Object.fromEntries(files),
      HttpClient.make((req, url) => {
        if (req.body._tag !== "Uint8Array") {
          throw new Error("Expected binary upload")
        }
        uploaded.set(keyOf(url), new Uint8Array(req.body.body))
        return Effect.succeed(res(req))
      }),
      undefined,
      datasetKey(datasetDigest),
    )
    assert.isTrue(Exit.isSuccess(result))
    const bucket = {
      async get(key: string) {
        const bytes = uploaded.get(key)
        return bytes ? new Response(bytes) : null
      },
    }
    const read = () =>
      serveArchive(
        bucket,
        new Request(
          "https://example.org/docs/v4/api/releases/4.2.0/effect/Array",
        ),
        async (page) => new Response(page.snippets?.["sig:make"]),
      )
    const response = await read()
    assert.equal(response?.status, 200)
    assert.include(response?.headers.get("server-timing") ?? "", "desc=gzip")
    assert.equal(await response?.text(), "<pre><code>highlighted</code></pre>")
    for (const key of uploaded.keys()) {
      if (key.includes("/objects/")) {
        uploaded.set(key, new Uint8Array(gzipSync("{}")))
      }
    }
    assert.equal((await read())?.status, 503)
  })

  test("respects bounded 429 Retry-After, retries 5xx/transport, and fails fast on 403 before pointer", async () => {
    const attempts = new Map<string, number>()
    const hit = Latch.makeUnsafe(false)
    const retryExit = await runUpload(
      {
        "o/0.json": "{}",
        "o/1.json": "{}",
        [DATASET_KEY]: "{}",
        [POINTER_KEY]: JSON.stringify({ format: 1, dataset: "b".repeat(64) }),
      },
      HttpClient.make((req, url) => {
        const key = keyOf(url)
        const n = (attempts.get(key) ?? 0) + 1
        attempts.set(key, n)
        if (key === "o/0.json" && n === 1) {
          hit.openUnsafe()
          return Effect.succeed(res(req, 429, "slow", { "Retry-After": "5" }))
        }
        if (key === "o/1.json" && n <= 2) return Effect.succeed(res(req, 503))
        return Effect.succeed(res(req))
      }),
      () =>
        Effect.gen(function* () {
          yield* hit.await
          yield* tick()
          yield* TestClock.adjust("4 seconds")
          assert.strictEqual(attempts.get("o/0.json"), 1)
          yield* TestClock.adjust("2 seconds")
          yield* tick()
          yield* TestClock.adjust("2 seconds")
        }),
    )
    assert.isTrue(Exit.isSuccess(retryExit))
    assert.strictEqual(attempts.get("o/0.json"), 2)
    assert.strictEqual(attempts.get("o/1.json"), 3)

    let capped = 0
    const cappedExit = await runUpload(
      MIN_FILES,
      HttpClient.make((req) => {
        capped++
        return Effect.succeed(res(req, 429, "slow", { "Retry-After": "60" }))
      }),
    )
    assert.isTrue(Exit.isFailure(cappedExit))
    assert.strictEqual(capped, 1)

    const seen: Array<string> = []
    let n403 = 0
    const exit403 = await runUpload(
      MIN_FILES,
      HttpClient.make((req, url) => {
        if (url.href.endsWith("a.json")) {
          n403++
          return Effect.succeed(res(req, 403, `denied ${CF_TOKEN}`))
        }
        seen.push(url.href)
        return Effect.succeed(res(req))
      }),
    )
    assert.isTrue(Exit.isFailure(exit403))
    assert.strictEqual(n403, 1)
    assert.isFalse(String(exit403).includes(CF_TOKEN))
    assert.isFalse(
      seen.some(
        (u) => u.endsWith(DATASET_KEY + ".gz") || u.endsWith(POINTER_KEY),
      ),
    )

    let nErr = 0
    const errHit = Latch.makeUnsafe(false)
    const errExit = await runUpload(
      MIN_FILES,
      HttpClient.make((request) => {
        nErr++
        errHit.openUnsafe()
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error(`hangup ${CF_TOKEN}`),
            }),
          }),
        )
      }),
      () =>
        Effect.gen(function* () {
          yield* errHit.await
          for (let i = 0; i < 6; i++) yield* TestClock.adjust("15 seconds")
        }),
    )
    assert.isTrue(Exit.isFailure(errExit))
    assert.strictEqual(nErr, 5)
    assert.isFalse(String(errExit).includes(CF_TOKEN))
  })

  test("cleans up scoped temp dir and omits secrets when restore fails", async () => {
    let dataDir: string | undefined
    const spawner = {
      exitCode: (cmd: { _tag: string; args?: ReadonlyArray<unknown> }) => {
        const i =
          cmd._tag === "StandardCommand"
            ? (cmd.args?.indexOf("--data") ?? -1)
            : -1
        if (i >= 0) dataDir = String(cmd.args![i + 1])
        return Effect.succeed(ChildProcessSpawner.ExitCode(1))
      },
    } as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"]

    const exit = await Effect.runPromiseExit(
      seedPreviewArchive().pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            ConfigProvider.layer(ConfigProvider.fromEnvRecord(env())),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("no HTTP")),
            ),
          ),
        ),
      ),
    )
    assert.isTrue(Exit.isFailure(exit))
    assert.isFalse(String(exit).includes(GH_TOKEN))
    assert.isFalse(String(exit).includes(CF_TOKEN))
    assert.isDefined(dataDir)
    const exists = await Effect.runPromise(
      FileSystem.FileSystem.use((fs) => fs.exists(dirname(dataDir!))).pipe(
        Effect.provide(NodeServices.layer),
      ),
    )
    assert.isFalse(exists)
  })
})
