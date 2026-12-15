import type * as Dataset from "@website/api-reference/Dataset"
import * as Domain from "@website/domain/ApiReference"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
  ARCHIVE_FORMAT,
  datasetKey,
  decodeArchiveDataset,
  decodeArchiveObject,
  decodeCachedHtml,
  decodeReleasePointer,
  encodeCachedHtml,
  objectKey,
  parseArchiveRoute,
  releasePointerKey,
  renderedHtmlKey,
  resolveArchiveDocument,
  sha256Hex,
  type ArchiveDataset,
  type ArchiveRoute,
  type CachedHtml,
} from "./archive-data.ts"

export const ARCHIVE_CACHE_HEADER = "X-Archive-Cache"
// Actual Astro dev SSR for /docs/v4/api/releases/4.2.0/effect/Schema measured
// 9,070,057 bytes (~8.65 MiB). A bounded 10 MiB limit caches pages of that size
// with headroom while still bounding buffered and stored HTML sizes.
export const MAX_CACHED_HTML_BYTES = 10 * 1024 * 1024

const DEFAULT_PUBLIC_CACHE_CONTROL = "public, max-age=60"
const POSTHOG_COOKIE_NAME = /^ph_[A-Za-z0-9][A-Za-z0-9_-]*_posthog$/
// RFC 6265 cookie-value excludes whitespace, commas, semicolons, quotes, and
// backslashes (optional surrounding DQUOTEs allowed), which also prevents
// comma-joined Cookie headers from smuggling non-PostHog cookies.
const RFC6265_COOKIE_VALUE =
  /^(?:[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*|"[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*")$/
const CACHE_DIRECTIVE =
  /(?:^|,)\s*([^=,\s]+)(?:\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^,]*)))?/g

const STRIPPED_CACHE_HEADERS = new Set([
  "age",
  "connection",
  "content-encoding",
  "content-length",
  "date",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  ARCHIVE_CACHE_HEADER.toLowerCase(),
])

export interface ArchivePage {
  readonly channel: string
  readonly release: string
  readonly entries: ReadonlyArray<Dataset.ModuleEntry>
  readonly entry?: Dataset.ModuleEntry | undefined
  readonly packageSlug?: string | undefined
  readonly document?: Dataset.ModuleDocument | undefined
  readonly snippets?: Readonly<Record<string, string>> | undefined
}

export interface ArchiveBucketObject {
  readonly body?: ReadableStream<Uint8Array> | null | undefined
  readonly text: () => Promise<string>
  readonly arrayBuffer?: (() => Promise<ArrayBuffer>) | undefined
  readonly httpEtag?: string | undefined
}

export interface ArchiveBucket {
  readonly get: (key: string) => Promise<ArchiveBucketObject | null>
  readonly put?: ((key: string, value: string) => Promise<unknown>) | undefined
}

class BucketError extends Schema.TaggedError<
  BucketError,
  { readonly brand: unique symbol }
>()("BucketError", {
  key: Schema.String,
  cause: Schema.Defect(),
}) {}

class IntegrityError extends Schema.TaggedError<
  IntegrityError,
  { readonly brand: unique symbol }
>()("IntegrityError", {
  key: Schema.String,
  message: Schema.String,
}) {}

class RenderError extends Schema.TaggedError<
  RenderError,
  { readonly brand: unique symbol }
>()("RenderError", {
  cause: Schema.Defect(),
}) {}

class InvalidRevisionError extends Schema.TaggedError<
  InvalidRevisionError,
  { readonly brand: unique symbol }
>()("InvalidRevisionError", {
  message: Schema.String,
}) {}

type RequestCacheMode = "read-write" | "read-only" | "bypass"

type RouteMatch =
  | { readonly _tag: "Index" }
  | { readonly _tag: "Package"; readonly packageSlug: string }
  | { readonly _tag: "Module"; readonly entry: Dataset.ModuleEntry }

type BoundedHtmlResult =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Buffered"; readonly html: string }
  | { readonly _tag: "Overflow"; readonly stream: ReadableStream<Uint8Array> }

const notFound = () => new Response(null, { status: 404 })
const unavailable = () =>
  new Response(null, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  })

function getBucketObject(bucket: ArchiveBucket, key: string) {
  return Effect.tryPromise({
    try: () => bucket.get(key),
    catch: (cause) => new BucketError({ key, cause }),
  })
}

function readObjectText(key: string, object: ArchiveBucketObject) {
  return Effect.tryPromise({
    try: () => object.text(),
    catch: (cause) => new BucketError({ key, cause }),
  })
}

const readVerifiedText = Effect.fn("ApiReference.Archive.readVerifiedText")(
  function* (bucket: ArchiveBucket, key: string, expectedSha256: string) {
    const object = yield* getBucketObject(bucket, key)
    if (!object) {
      return yield* new IntegrityError({
        key,
        message: "Referenced archive object is missing",
      })
    }
    const { bytes, text } = yield* Effect.tryPromise({
      try: async () => {
        if (typeof object.arrayBuffer === "function") {
          const bytes = new Uint8Array(await object.arrayBuffer())
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
          return { bytes, text }
        }
        const text = await object.text()
        return { bytes: new TextEncoder().encode(text), text }
      },
      catch: (cause) => new BucketError({ key, cause }),
    })
    const actual = yield* sha256Hex(bytes)
    if (actual !== expectedSha256) {
      return yield* new IntegrityError({
        key,
        message: `SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`,
      })
    }
    return text
  },
)

function splitHeaderTokens(value: string | null): Array<string> {
  return value === null
    ? []
    : value
        .split(",")
        .map((part) => part.trim().toLowerCase())
        .filter((part) => part.length > 0)
}

function parseDirectives(
  value: string,
): Array<readonly [string, string | undefined]> {
  return Array.from(value.matchAll(CACHE_DIRECTIVE), (match) => [
    match[1]!.toLowerCase(),
    match[2] !== undefined
      ? match[2].replace(/\\(.)/g, "$1")
      : match[3]?.trim(),
  ])
}

function acceptsHtml(accept: string | null): boolean {
  if (accept === null || accept.trim().length === 0) {
    return true
  }
  return accept.split(",").some((rawRange) => {
    const [rawType, ...params] = rawRange.split(";")
    const mediaType = rawType?.trim().toLowerCase()
    if (
      mediaType !== "text/html" &&
      mediaType !== "text/*" &&
      mediaType !== "*/*"
    ) {
      return false
    }
    return params.every((param) => {
      const [key, val] = param.split("=", 2)
      if (key?.trim().toLowerCase() !== "q") {
        return true
      }
      const q = Number(val?.trim())
      return !Number.isNaN(q) && q > 0 && q <= 1
    })
  })
}

function isPostHogOnlyCookieHeader(header: string): boolean {
  const pairs = header.split(";")
  return (
    pairs.length > 0 &&
    pairs.every((raw) => {
      const trimmed = raw.trim()
      const eq = trimmed.indexOf("=")
      return (
        eq > 0 &&
        POSTHOG_COOKIE_NAME.test(trimmed.slice(0, eq)) &&
        RFC6265_COOKIE_VALUE.test(trimmed.slice(eq + 1))
      )
    })
  )
}

function requestCacheMode(request: Request, url: URL): RequestCacheMode {
  if (
    url.search.length > 0 ||
    request.headers.has("authorization") ||
    !acceptsHtml(request.headers.get("accept"))
  ) {
    return "bypass"
  }
  const requestCacheControl = request.headers.get("cache-control")
  if (
    requestCacheControl !== null &&
    parseDirectives(requestCacheControl).some(([name]) => name === "no-store")
  ) {
    return "bypass"
  }
  const cookie = request.headers.get("cookie")
  if (cookie === null) {
    return "read-write"
  }
  return isPostHogOnlyCookieHeader(cookie) ? "read-only" : "bypass"
}

function isHtmlContentType(contentType: string | null): boolean {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() === "text/html"
}

function hasCacheableCacheControl(cacheControl: string | null): boolean {
  if (cacheControl === null || cacheControl.trim().length === 0) {
    return true
  }
  let sMaxAge: number | undefined
  let maxAge: number | undefined
  for (const [name, arg] of parseDirectives(cacheControl)) {
    if (name === "private" || name === "no-store" || name === "no-cache") {
      return false
    }
    if (name === "s-maxage" || name === "max-age") {
      if (arg === undefined || !/^\d+$/.test(arg)) {
        return false
      }
      if (name === "s-maxage") {
        sMaxAge = Number(arg)
      } else {
        maxAge = Number(arg)
      }
    }
  }
  return (sMaxAge ?? maxAge ?? 1) > 0
}

function isCacheableResponse(response: Response): boolean {
  const { headers } = response
  if (
    response.status !== 200 ||
    !isHtmlContentType(headers.get("content-type")) ||
    headers.has("set-cookie") ||
    headers.has("www-authenticate") ||
    headers.has("proxy-authenticate") ||
    headers.has("content-encoding") ||
    !hasCacheableCacheControl(headers.get("cache-control")) ||
    splitHeaderTokens(headers.get("pragma")).includes("no-cache") ||
    !splitHeaderTokens(headers.get("vary")).every(
      (token) => token === "accept-encoding",
    )
  ) {
    return false
  }
  const contentLength = headers.get("content-length")
  if (contentLength !== null) {
    const parsed = Number(contentLength)
    if (!Number.isNaN(parsed) && parsed > MAX_CACHED_HTML_BYTES) {
      return false
    }
  }
  return true
}

function extractStoredHeaders(source: Headers): Array<[string, string]> {
  const entries: Array<[string, string]> = []
  let hasCacheControl = false
  source.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (STRIPPED_CACHE_HEADERS.has(lower)) {
      return
    }
    if (lower === "cache-control") {
      hasCacheControl = true
    }
    entries.push([name, value])
  })
  if (!hasCacheControl) {
    entries.push(["cache-control", DEFAULT_PUBLIC_CACHE_CONTROL])
  }
  return entries
}

function buildHeadersFromCached(
  stored: ReadonlyArray<readonly [string, string]>,
  cacheStatus: "HIT" | "MISS",
): Headers {
  const headers = new Headers()
  for (const [name, value] of stored) {
    headers.append(name, value)
  }
  headers.set(ARCHIVE_CACHE_HEADER, cacheStatus)
  return headers
}

function isValidCachedHeaders(
  headers: ReadonlyArray<readonly [string, string]>,
): boolean {
  let hasHtmlContentType = false
  for (const [name, value] of headers) {
    const lower = name.toLowerCase()
    if (STRIPPED_CACHE_HEADERS.has(lower)) {
      return false
    }
    if (lower === "content-type" && isHtmlContentType(value)) {
      hasHtmlContentType = true
    }
  }
  return hasHtmlContentType
}

function passthroughMiss(
  rendered: Response,
  body: ReadableStream<Uint8Array> | null,
): Response {
  const headers = new Headers(rendered.headers)
  headers.set(ARCHIVE_CACHE_HEADER, "MISS")
  return new Response(body, {
    status: rendered.status,
    statusText: rendered.statusText,
    headers,
  })
}

function concatBytes(
  chunks: ReadonlyArray<Uint8Array>,
  totalBytes: number,
): Uint8Array {
  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try {
    reader.releaseLock()
  } catch {
    // Ignore lock release errors after cancellation or failure.
  }
}

function resumeStream(
  chunks: Array<Uint8Array>,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  const buffered: Array<Uint8Array | undefined> = chunks
  let index = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < buffered.length) {
        const chunk = buffered[index]!
        buffered[index] = undefined
        index += 1
        controller.enqueue(chunk)
        return
      }
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            releaseReader(reader)
            controller.close()
            return
          }
          if (value.byteLength > 0) {
            controller.enqueue(value)
            return
          }
        }
      } catch (error) {
        releaseReader(reader)
        throw error
      }
    },
    async cancel(reason) {
      buffered.length = 0
      try {
        await reader.cancel(reason)
      } finally {
        releaseReader(reader)
      }
    },
  })
}

function readBoundedHtml(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Effect.Effect<BoundedHtmlResult, RenderError> {
  if (body === null) {
    return Effect.succeed({ _tag: "Empty" })
  }
  return Effect.tryPromise({
    try: async (): Promise<BoundedHtmlResult> => {
      const reader = body.getReader()
      const chunks: Array<Uint8Array> = []
      let totalBytes = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            releaseReader(reader)
            if (totalBytes === 0) {
              return { _tag: "Empty" }
            }
            const bytes =
              chunks.length === 1 ? chunks[0]! : concatBytes(chunks, totalBytes)
            const html = new TextDecoder("utf-8").decode(bytes)
            return html.length > 0
              ? { _tag: "Buffered", html }
              : { _tag: "Empty" }
          }
          if (value.byteLength === 0) {
            continue
          }
          chunks.push(value)
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            return {
              _tag: "Overflow",
              stream: resumeStream(chunks, reader),
            }
          }
        }
      } catch (error) {
        releaseReader(reader)
        throw error
      }
    },
    catch: (cause) => new RenderError({ cause }),
  })
}

const readCachedHtml = Effect.fn("ApiReference.Archive.readCachedHtml")(
  function* (bucket: ArchiveBucket, key: string) {
    const object = yield* getBucketObject(bucket, key).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Archive HTML cache read failed", error).pipe(
          Effect.as(null),
        ),
      ),
    )
    if (!object) {
      return undefined
    }
    return yield* readObjectText(key, object).pipe(
      Effect.flatMap(decodeCachedHtml),
      Effect.map((entry) =>
        isValidCachedHeaders(entry.headers) ? entry : undefined,
      ),
      Effect.catch((error) =>
        Effect.logWarning(
          "Ignoring invalid archive HTML cache entry",
          error,
        ).pipe(Effect.as(undefined)),
      ),
    )
  },
)

const writeCachedHtml = Effect.fn("ApiReference.Archive.writeCachedHtml")(
  function* (bucket: ArchiveBucket, key: string, payload: CachedHtml) {
    const put = bucket.put
    if (!put) {
      return
    }
    yield* encodeCachedHtml(payload).pipe(
      Effect.flatMap((serialized) =>
        Effect.tryPromise({
          try: () => put.call(bucket, key, serialized),
          catch: (cause) => new BucketError({ key, cause }),
        }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Archive HTML cache write failed", error),
      ),
    )
  },
)

const loadVerifiedDataset = Effect.fn(
  "ApiReference.Archive.loadVerifiedDataset",
)(function* (
  bucket: ArchiveBucket,
  route: ArchiveRoute,
  datasetDigest: string,
) {
  const dKey = datasetKey(datasetDigest)
  const datasetText = yield* readVerifiedText(bucket, dKey, datasetDigest)
  const dataset = yield* decodeArchiveDataset(datasetText)
  if (dataset.channel !== route.channel || dataset.release !== route.release) {
    return yield* new IntegrityError({
      key: dKey,
      message: `Dataset ${dataset.channel}/${dataset.release} does not match route ${route.channel}/${route.release}`,
    })
  }
  return { dataset, dKey }
})

function matchArchiveRoute(
  dataset: ArchiveDataset,
  route: ArchiveRoute,
): RouteMatch | undefined {
  if (route.packageSlug === undefined) {
    return { _tag: "Index" }
  }
  if (route.modulePath === undefined) {
    return dataset.entries.some(
      (entry) => entry.data.packageSlug === route.packageSlug,
    )
      ? { _tag: "Package", packageSlug: route.packageSlug }
      : undefined
  }
  const expectedId = Domain.moduleId(
    route.channel,
    route.packageSlug,
    route.modulePath,
  )
  const entry = dataset.entries.find((item) => item.id === expectedId)
  return entry ? { _tag: "Module", entry } : undefined
}

const buildArchivePage = Effect.fn("ApiReference.Archive.buildArchivePage")(
  function* (
    bucket: ArchiveBucket,
    route: ArchiveRoute,
    dataset: ArchiveDataset,
    dKey: string,
    matched: RouteMatch,
  ) {
    const base = {
      channel: route.channel,
      release: route.release,
      entries: dataset.entries,
    }
    if (matched._tag === "Index") {
      return base satisfies ArchivePage
    }
    if (matched._tag === "Package") {
      return {
        ...base,
        packageSlug: matched.packageSlug,
      } satisfies ArchivePage
    }
    const { entry } = matched
    const digest = Object.hasOwn(dataset.objects, entry.id)
      ? dataset.objects[entry.id]
      : undefined
    if (!digest) {
      return yield* new IntegrityError({
        key: dKey,
        message: `Missing object digest for ${entry.id}`,
      })
    }
    const objectText = yield* readVerifiedText(
      bucket,
      objectKey(digest),
      digest,
    )
    const archiveObject = yield* decodeArchiveObject(objectText)
    return {
      ...base,
      packageSlug: route.packageSlug,
      entry,
      document: resolveArchiveDocument(
        archiveObject.document,
        entry,
        route.channel,
        route.release,
      ),
      snippets: archiveObject.snippets,
    } satisfies ArchivePage
  },
)

const serveArchiveEffect = Effect.fn("ApiReference.Archive.serve")(function* (
  bucket: ArchiveBucket | null | undefined,
  request: Request,
  websiteRevision: string,
  render: (page: ArchivePage) => Promise<Response>,
) {
  const head = request.method === "HEAD"
  if (request.method !== "GET" && !head) {
    return undefined
  }
  const url = URL.parse(request.url)
  if (!url) {
    return undefined
  }

  const parsed = parseArchiveRoute(url.pathname)
  if (parsed._tag === "NotArchive") {
    return undefined
  }
  if (parsed._tag === "Invalid") {
    return notFound()
  }
  if (!bucket) {
    return undefined
  }

  const { route } = parsed
  const pointerKey = releasePointerKey(route.channel, route.release)
  const pointerObject = yield* getBucketObject(bucket, pointerKey)
  if (!pointerObject) {
    // Absent release pointer means this release is not opted into SSR archives.
    return undefined
  }
  const pointerText = yield* readObjectText(pointerKey, pointerObject)
  const pointer = yield* decodeReleasePointer(pointerText)

  if (websiteRevision.trim().length === 0) {
    return yield* new InvalidRevisionError({
      message: "websiteRevision must be non-empty",
    })
  }

  const cacheMode = requestCacheMode(request, url)
  const cacheKey =
    cacheMode !== "bypass"
      ? yield* renderedHtmlKey(websiteRevision, pointer.dataset, route)
      : undefined

  // Note on concurrent miss coalescing:
  // We intentionally do not share in-flight render or R2 promises across
  // requests in module-level memory. Cloudflare Workers enforces per-request
  // I/O isolation ("Cannot perform I/O on behalf of a different request") and
  // module-level maps risk isolate memory leaks. Simultaneous cold misses
  // perform duplicate renders and idempotent nonfatal R2 puts to the same key.
  if (cacheKey !== undefined) {
    const cached = yield* readCachedHtml(bucket, cacheKey)
    if (cached !== undefined) {
      return new Response(head ? null : cached.html, {
        status: 200,
        headers: buildHeadersFromCached(cached.headers, "HIT"),
      })
    }
  }

  const { dataset, dKey } = yield* loadVerifiedDataset(
    bucket,
    route,
    pointer.dataset,
  )
  const matched = matchArchiveRoute(dataset, route)
  if (matched === undefined) {
    return notFound()
  }

  if (head) {
    const headers = new Headers({
      "content-type": "text/html; charset=utf-8",
      [ARCHIVE_CACHE_HEADER]: "MISS",
    })
    if (cacheMode !== "bypass") {
      headers.set("cache-control", DEFAULT_PUBLIC_CACHE_CONTROL)
    }
    return new Response(null, { status: 200, headers })
  }

  const page = yield* buildArchivePage(bucket, route, dataset, dKey, matched)
  const rendered = yield* Effect.tryPromise({
    try: () => render(page),
    catch: (cause) => new RenderError({ cause }),
  })

  if (
    cacheMode !== "read-write" ||
    cacheKey === undefined ||
    !isCacheableResponse(rendered)
  ) {
    return passthroughMiss(rendered, rendered.body)
  }

  const bodyResult = yield* readBoundedHtml(
    rendered.body,
    MAX_CACHED_HTML_BYTES,
  )
  if (bodyResult._tag !== "Buffered") {
    return passthroughMiss(
      rendered,
      bodyResult._tag === "Overflow" ? bodyResult.stream : null,
    )
  }

  const storedHeaders = extractStoredHeaders(rendered.headers)
  yield* writeCachedHtml(bucket, cacheKey, {
    format: ARCHIVE_FORMAT,
    headers: storedHeaders,
    html: bodyResult.html,
  })

  return new Response(bodyResult.html, {
    status: rendered.status,
    statusText: rendered.statusText,
    headers: buildHeadersFromCached(storedHeaders, "MISS"),
  })
})

/**
 * Serve opted-in SSR API reference archive requests from R2 metadata and
 * reuse rendered public HTML globally in R2. Returns `undefined` for non-archive
 * routes or releases without an archive pointer so the existing HTML path runs.
 */
export async function serveArchive(
  bucket: ArchiveBucket | null | undefined,
  request: Request,
  websiteRevision: string,
  render: (page: ArchivePage) => Promise<Response>,
): Promise<Response | undefined> {
  return Effect.runPromise(
    serveArchiveEffect(bucket, request, websiteRevision, render).pipe(
      Effect.catch((error) =>
        Effect.logError(error).pipe(Effect.as(unavailable())),
      ),
    ),
  )
}
