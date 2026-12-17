#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Digest from "@website/api-reference/Digest"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { gzipSync } from "node:zlib"
import {
  ARCHIVE_PREFIX,
  datasetKey as datasetKeyOf,
  decodeArchiveDataset,
  decodeReleasePointer,
  encodeReleasePointer,
  modulePathKey,
  objectKey,
  releasePointerKey,
} from "../src/features/api-reference/archive-data.ts"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  isPreviewJsonArchiveDeployment,
  parsePreviewPullRequest,
  PREVIEW_JSON_ARCHIVE_RELEASE,
  previewApiReferenceBucketName,
} from "../src/features/api-reference/preview-json-archive.ts"
import { exportApiArchive } from "./export-api-archive-lib.ts"

const SNAPSHOT_REPO = "Effect-TS/website"
const SNAPSHOT_TAG =
  "api-reference-474d69746b7f448991c04f595af458a0d69ef3726700202200ce8a66db209aea"
const CF_API = "https://api.cloudflare.com/client/v4"
const CONCURRENCY = 8
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]+$/
const CONTENT_TYPES: Record<string, string> = {
  gz: "application/gzip",
  json: "application/json; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
  html: "text/html; charset=utf-8",
}

export class SeedError extends Schema.TaggedError<
  SeedError,
  { readonly brand: unique symbol }
>()("SeedError", { message: Schema.String }) {}

const fail = (message: string) => new SeedError({ message })
const decodeDataset = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ dataset: Digest.DatasetId })),
)

export const loadSeedConfig = Effect.fn("seedPreviewArchive.loadSeedConfig")(
  function* () {
    const raw = yield* Config.all({
      cloudflareApiToken: Config.Redacted("CLOUDFLARE_API_TOKEN"),
      cloudflareAccountId: Config.String("CLOUDFLARE_ACCOUNT_ID"),
      githubToken: Config.Redacted("GITHUB_TOKEN"),
      pullRequest: Config.String("PULL_REQUEST"),
      stage: Config.String("STAGE"),
      eventName: Config.String("GITHUB_EVENT_NAME"),
      headRef: Config.String("GITHUB_HEAD_REF"),
      bucket: Config.String("PREVIEW_ARCHIVE_BUCKET"),
    }).pipe(Effect.mapError((e) => fail(e.message)))

    if (
      !Redacted.value(raw.cloudflareApiToken).trim() ||
      !Redacted.value(raw.githubToken).trim() ||
      !ACCOUNT_ID_RE.test(raw.cloudflareAccountId)
    ) {
      return yield* fail("Invalid Cloudflare or GitHub credentials")
    }
    const pullRequest = parsePreviewPullRequest(raw.pullRequest)
    if (
      pullRequest === undefined ||
      !isPreviewJsonArchiveDeployment({
        eventName: raw.eventName,
        headRef: raw.headRef,
        pullRequest,
        stage: raw.stage,
      })
    ) {
      return yield* fail(`Refusing non-preview deployment (${raw.stage})`)
    }
    const expectedBucket = previewApiReferenceBucketName(pullRequest)
    if (raw.bucket !== expectedBucket) {
      return yield* fail(`PREVIEW_ARCHIVE_BUCKET must equal ${expectedBucket}`)
    }
    return raw
  },
)

export const uploadArchive = Effect.fn("seedPreviewArchive.uploadArchive")(
  function* (
    config: {
      readonly cloudflareAccountId: string
      readonly cloudflareApiToken: Redacted.Redacted
      readonly bucket: string
    },
    outputDir: string,
    datasetKey: string,
    pointerKey: string,
  ) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.tap((res) => res.arrayBuffer.pipe(Effect.ignore)),
      HttpClient.filterStatusOk,
      HttpClient.retryTransient({
        retryOn: "errors-only",
        times: 4,
        while: (e) =>
          HttpClientError.isHttpClientError(e) &&
          e.reason._tag === "StatusCodeError" &&
          e.reason.response.status >= 500,
        schedule: Schedule.min([
          Schedule.exponential("250 millis"),
          Schedule.spaced("10 seconds"),
        ]).pipe(
          Schedule.jittered,
          Schedule.while(HttpClient.retryAfterAtMost("30 seconds")),
        ),
      }),
    )

    const entries = yield* fs.readDirectory(outputDir, { recursive: true })
    const files = yield* Effect.filter(
      entries,
      (e) =>
        fs
          .stat(path.join(outputDir, e))
          .pipe(Effect.map((s) => s.type === "File")),
      { concurrency: CONCURRENCY },
    )
    const keys = files.map((e) => e.split(path.sep).join("/")).sort()
    if (
      !keys.includes(datasetKey) ||
      !keys.includes(pointerKey) ||
      datasetKey === pointerKey
    ) {
      return yield* fail(`Invalid archive keys (${datasetKey}, ${pointerKey})`)
    }

    const readText = (key: string) =>
      fs.readFileString(path.join(outputDir, key))
    const pointer = yield* readText(pointerKey).pipe(
      Effect.flatMap(decodeReleasePointer),
      Effect.mapError(() => fail(`Invalid release pointer ${pointerKey}`)),
    )
    if (datasetKeyOf(pointer.dataset) !== datasetKey) {
      return yield* fail(`Pointer does not reference ${datasetKey}`)
    }
    const indexText = yield* readText(datasetKey)
    if (Digest.digest(indexText) !== pointer.dataset) {
      return yield* fail("Archive index does not match the pointer digest")
    }
    const index = yield* decodeArchiveDataset(indexText).pipe(
      Effect.mapError(() => fail(`Invalid dataset index ${datasetKey}`)),
    )

    // Each module gets its own by-path object so readers never need the index first.
    const objectPrefix = `${ARCHIVE_PREFIX}/objects/`
    if (releasePointerKey(index.channel, index.release) !== pointerKey) {
      return yield* fail("Archive index does not match the requested release")
    }
    const localObjects = new Set(keys.filter((k) => k.startsWith(objectPrefix)))
    const referenced = new Set<string>()
    const modules: Array<{ readonly source: string; readonly key: string }> = []
    for (const entry of index.entries) {
      const digest = index.objects[entry.id]
      const source = digest === undefined ? undefined : objectKey(digest)

      if (source === undefined || !localObjects.has(source)) {
        return yield* fail(`Missing object for ${entry.id}`)
      }
      const key = yield* Effect.try({
        try: () => modulePathKey(pointer.dataset, entry.id) + ".gz",
        catch: () => fail("Unsafe module path"),
      })
      referenced.add(source)
      modules.push({ source, key })
    }
    if (referenced.size !== localObjects.size) {
      return yield* fail("Dataset index does not reference every local object")
    }

    const base = `${CF_API}/accounts/${encodeURIComponent(config.cloudflareAccountId)}/r2/buckets/${encodeURIComponent(config.bucket)}/objects/`
    const auth = `Bearer ${Redacted.value(config.cloudflareApiToken)}`
    const put = Effect.fnUntraced(function* (
      remoteKey: string,
      bytes: Uint8Array,
    ) {
      const type =
        CONTENT_TYPES[remoteKey.split(".").at(-1) ?? ""] ??
        "application/octet-stream"
      const url = base + remoteKey.split("/").map(encodeURIComponent).join("/")
      const req = HttpClientRequest.put(url, {
        headers: { Authorization: auth, "Content-Type": type },
        body: HttpBody.uint8Array(bytes, type),
      })
      yield* client.execute(req).pipe(
        Effect.mapError((e) => {
          const reason = !HttpClientError.isHttpClientError(e)
            ? "request error"
            : e.reason._tag === "StatusCodeError"
              ? `HTTP ${e.reason.response.status}`
              : e.reason._tag
          return fail(`R2 PUT failed (${reason}) for ${remoteKey}`)
        }),
      )
    })
    const read = (key: string) => fs.readFile(path.join(outputDir, key))
    const uploadModule = Effect.fnUntraced(function* (
      module: (typeof modules)[number],
    ) {
      const bytes = yield* read(module.source)
      if (objectKey(Digest.digest(bytes)) !== module.source) {
        return yield* fail("Module bytes do not match " + module.source)
      }
      yield* put(module.key, gzipSync(bytes, { level: 4 }))
    })

    const assets = keys.filter(
      (k) =>
        k !== datasetKey && k !== pointerKey && !k.startsWith(objectPrefix),
    )
    const immutable = [
      ...assets.map((k) => read(k).pipe(Effect.flatMap((b) => put(k, b)))),
      ...modules.map((m) => uploadModule(m)),
    ]
    yield* Effect.all(immutable, { concurrency: CONCURRENCY, discard: true })
    yield* put(datasetKey + ".gz", gzipSync(indexText, { level: 4 }))
    // Keep the discovery pointer readable and switch it only after every object exists.
    const pointerJson = yield* encodeReleasePointer({
      ...pointer,
      layout: "by-path",
      encoding: "gzip",
    }).pipe(Effect.mapError(() => fail("Invalid release pointer")))
    yield* put(pointerKey, new TextEncoder().encode(pointerJson))
    return immutable.length + 2
  },
)

export const seedPreviewArchive = Effect.fn("seedPreviewArchive")(function* () {
  const config = yield* loadSeedConfig()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const workDir = yield* fs.makeTempDirectoryScoped({
        prefix: "seed-preview-archive-",
      })
      const [dataDir, storeDir, outputDir] = ["data", "store", "output"].map(
        (d) => path.join(workDir, d),
      )
      const noSecrets = {
        CLOUDFLARE_API_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
      }
      const cli = (
        args: ReadonlyArray<string>,
        env: Record<string, string | Redacted.Redacted | undefined>,
      ) =>
        ChildProcess.make("vp", ["exec", "api-reference", ...args], {
          env,
          extendEnv: true,
          stdin: "ignore",
        })

      const restoreArgs = [
        "snapshot",
        "restore",
        "--repository",
        SNAPSHOT_REPO,
        "--tag",
        SNAPSHOT_TAG,
        "--data",
        dataDir,
      ]
      const code = yield* spawner
        .exitCode(
          cli(restoreArgs, { ...noSecrets, GITHUB_TOKEN: config.githubToken }),
        )
        .pipe(Effect.mapError(() => fail("snapshot restore failed")))
      if (Number(code) !== 0) {
        return yield* fail(`snapshot restore exited ${code}`)
      }

      const compileOut = yield* spawner
        .string(
          cli(["compile", "--data", dataDir, "--output", storeDir], noSecrets),
        )
        .pipe(Effect.mapError(() => fail("compile failed")))
      const { dataset } = yield* decodeDataset(compileOut.trim()).pipe(
        Effect.mapError(() => fail("Invalid compile output")),
      )
      const exported = yield* exportApiArchive({
        storeDir,
        datasetId: dataset,
        release: PREVIEW_JSON_ARCHIVE_RELEASE,
        outputDir,
      }).pipe(Effect.mapError((e) => fail(`Export failed: ${e._tag}`)))

      return yield* uploadArchive(
        config,
        outputDir,
        exported.datasetKey,
        exported.pointerKey,
      )
    }),
  )
})

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  seedPreviewArchive().pipe(
    Effect.tap((n) => Console.log(`Seeded ${n} preview archive objects`)),
    Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  )
}
