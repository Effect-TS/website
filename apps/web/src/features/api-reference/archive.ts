import type * as Dataset from "@website/api-reference/Dataset"
import * as Domain from "@website/domain/ApiReference"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Schema from "effect/Schema"
import {
  datasetKey,
  decodeArchiveDataset,
  decodeArchiveObject,
  decodeReleasePointer,
  modulePathKey,
  objectKey,
  parseArchiveRoute,
  releasePointerKey,
  resolveArchiveDocument,
  sha256Hex,
  type ArchiveDataset,
  type ArchiveRoute,
} from "./archive-data.ts"

// No stale-while-revalidate or stale-if-error: a purge or republish must not
// keep serving an old page while the edge revalidates in the background.
const PUBLIC_CACHE_CONTROL =
  "public, max-age=60, s-maxage=86400, must-revalidate"
// Origin cache policy headers that must not reach the edge alongside ours.
const CDN_POLICY_HEADERS = [
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "surrogate-control",
]

const cacheTags = (route: ArchiveRoute) =>
  `api-archive,api-archive-${route.channel}-${route.release}`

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

type RouteMatch =
  | { readonly _tag: "Index" }
  | { readonly _tag: "Package"; readonly packageSlug: string }
  | { readonly _tag: "Module"; readonly entry: Dataset.ModuleEntry }

const notFound = () =>
  new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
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

async function readObjectBytes(
  bucket: ArchiveBucket,
  key: string,
  gzip: boolean,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  const object = await bucket.get(key)
  if (!object) {
    return undefined
  }
  if (signal?.aborted) {
    await object.body?.cancel().catch(() => {})
    throw signal.reason
  }
  if (gzip) {
    const body = new Response(object.body).body
    if (!body) {
      throw new Error("Missing gzip stream")
    }
    const stream = body.pipeThrough(new DecompressionStream("gzip"))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  }
  if (typeof object.arrayBuffer === "function") {
    return new Uint8Array(await object.arrayBuffer())
  }
  return new TextEncoder().encode(await object.text())
}

const fetchObjectBytes = Effect.fnUntraced(function* (
  bucket: ArchiveBucket,
  key: string,
  gzip: boolean,
) {
  const start = performance.now()
  const bytes = yield* Effect.tryPromise({
    try: (signal) => readObjectBytes(bucket, key, gzip, signal),
    catch: (cause) => new BucketError({ key, cause }),
  })
  return { key, bytes, duration: performance.now() - start }
})

const verifyText = Effect.fnUntraced(function* (
  key: string,
  bytes: Uint8Array | undefined,
  expectedSha256: string,
) {
  if (!bytes) {
    return yield* new IntegrityError({
      key,
      message: "Referenced archive object is missing",
    })
  }
  const actual = yield* sha256Hex(bytes)
  if (actual !== expectedSha256) {
    return yield* new IntegrityError({
      key,
      message: `SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`,
    })
  }
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: (cause) => new BucketError({ key, cause }),
  })
})

const readVerifiedText = Effect.fn("ApiReference.Archive.readVerifiedText")(
  function* (
    bucket: ArchiveBucket,
    rawKey: string,
    expectedSha256: string,
    gzip: boolean,
  ) {
    const key = gzip ? rawKey + ".gz" : rawKey
    const { bytes } = yield* fetchObjectBytes(bucket, key, gzip)
    return yield* verifyText(key, bytes, expectedSha256)
  },
)

type ModuleFetch = Fiber.Fiber<
  Effect.Success<ReturnType<typeof fetchObjectBytes>>,
  BucketError
>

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

function publicRequest(request: Request, url: URL) {
  return (
    !url.search &&
    !request.headers.has("authorization") &&
    !request.headers.has("cookie") &&
    acceptsHtml(request.headers.get("accept")) &&
    !/\bno-store\b/i.test(request.headers.get("cache-control") ?? "")
  )
}

function publicResponse({ status, headers }: Response) {
  return (
    status === 200 &&
    /^text\/html(?:;|$)/i.test(headers.get("content-type") ?? "") &&
    !headers.has("set-cookie") &&
    !headers.has("www-authenticate") &&
    !headers.has("proxy-authenticate") &&
    !headers.has("content-encoding") &&
    !headers.has("pragma") &&
    !["cache-control", ...CDN_POLICY_HEADERS].some((name) =>
      /\b(?:private|no-store|no-cache)\b|\b(?:s-maxage|max-age)\s*=\s*"?0+\b/i.test(
        headers.get(name) ?? "",
      ),
    ) &&
    (!headers.has("vary") ||
      headers.get("vary")?.trim().toLowerCase() === "accept-encoding")
  )
}

// Only keep completed, verified data. A pending R2 read belongs to its request.
// Always read the small release pointer first so republishing changes the digest.
const indexes = new WeakMap<
  ArchiveBucket,
  { digest: string; dataset: ArchiveDataset }
>()

const loadVerifiedDataset = Effect.fn(
  "ApiReference.Archive.loadVerifiedDataset",
)(function* (
  bucket: ArchiveBucket,
  route: ArchiveRoute,
  datasetDigest: string,
  gzip: boolean,
) {
  const dKey = datasetKey(datasetDigest)
  const last = indexes.get(bucket)
  const reused = last?.digest === datasetDigest
  const dataset = reused
    ? last.dataset
    : yield* decodeArchiveDataset(
        yield* readVerifiedText(bucket, dKey, datasetDigest, gzip),
      )
  if (dataset.channel !== route.channel || dataset.release !== route.release) {
    return yield* new IntegrityError({
      key: dKey,
      message: `Dataset ${dataset.channel}/${dataset.release} does not match route ${route.channel}/${route.release}`,
    })
  }
  if (!reused) {
    indexes.set(bucket, { digest: datasetDigest, dataset })
  }
  return { dataset, dKey, reused }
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
    gzip: boolean,
    prefetched: ModuleFetch | undefined,
  ) {
    const base = {
      channel: route.channel,
      release: route.release,
      entries: dataset.entries,
    }
    if (matched._tag === "Index") {
      return { page: base satisfies ArchivePage, moduleDuration: undefined }
    }
    if (matched._tag === "Package") {
      return {
        page: {
          ...base,
          packageSlug: matched.packageSlug,
        } satisfies ArchivePage,
        moduleDuration: undefined,
      }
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
    const start = performance.now()
    let fetchDuration = 0
    let objectText: string
    if (prefetched) {
      // The read started before the dataset was verified; trust its bytes only
      // once they match the digest the verified dataset assigns to this entry.
      const fetched = yield* Fiber.join(prefetched)
      fetchDuration = fetched.duration
      objectText = yield* verifyText(fetched.key, fetched.bytes, digest)
    } else {
      objectText = yield* readVerifiedText(
        bucket,
        objectKey(digest),
        digest,
        gzip,
      )
    }
    const archiveObject = yield* decodeArchiveObject(objectText)
    const page = {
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
    return {
      page,
      moduleDuration: fetchDuration + (performance.now() - start),
    }
  },
)

const serveArchiveEffect = Effect.fn("ApiReference.Archive.serve")(function* (
  bucket: ArchiveBucket | null | undefined,
  request: Request,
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
  const start = performance.now()
  const pointerKey = releasePointerKey(route.channel, route.release)
  const pointerObject = yield* getBucketObject(bucket, pointerKey)
  if (!pointerObject) {
    // Absent release pointer means this release is not opted into SSR archives.
    return undefined
  }
  const pointerText = yield* readObjectText(pointerKey, pointerObject)
  const pointer = yield* decodeReleasePointer(pointerText)

  const gzip = pointer.encoding === "gzip"
  const byPath = pointer.layout === "by-path"
  const pointerDone = performance.now()
  // In the by-path layout a module GET reads its object while the index loads.
  // Only valid module routes get here, and the read is interrupted if the
  // index rejects the route, so a miss costs at most one extra R2 GET.
  const prefetched =
    byPath &&
    !head &&
    route.packageSlug !== undefined &&
    route.modulePath !== undefined
      ? yield* Effect.forkChild(
          fetchObjectBytes(
            bucket,
            modulePathKey(
              pointer.dataset,
              Domain.moduleId(
                route.channel,
                route.packageSlug,
                route.modulePath,
              ),
            ) + (gzip ? ".gz" : ""),
            gzip,
          ),
          { startImmediately: true },
        )
      : undefined
  const { dataset, dKey, reused } = yield* loadVerifiedDataset(
    bucket,
    route,
    pointer.dataset,
    gzip,
  )
  const matched = matchArchiveRoute(dataset, route)
  if (matched === undefined) {
    if (prefetched) {
      yield* Fiber.interrupt(prefetched)
    }
    return notFound()
  }

  const indexDone = performance.now()
  const timing = [
    "pointer;dur=" + (pointerDone - start).toFixed(1),
    "index;dur=" +
      (indexDone - pointerDone).toFixed(1) +
      (reused ? ";desc=memory" : ";desc=r2"),
  ]
  const eligible = publicRequest(request, url)
  if (head) {
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": eligible ? PUBLIC_CACHE_CONTROL : "no-store",
      "Server-Timing": timing.join(", "),
    })
    if (eligible) {
      headers.set("Cache-Tag", cacheTags(route))
    }
    return new Response(null, { headers })
  }

  const { page, moduleDuration } = yield* buildArchivePage(
    bucket,
    route,
    dataset,
    dKey,
    matched,
    gzip,
    prefetched,
  )
  const pageDone = performance.now()
  if (moduleDuration !== undefined) {
    // By-path reads overlap the index, so this sums the read and the
    // verification rather than measuring wall time after the index.
    timing.push(
      "module;dur=" +
        moduleDuration.toFixed(1) +
        ";desc=" +
        (gzip ? "gzip" : "json") +
        (byPath ? "-by-path" : ""),
    )
  }
  const rendered = yield* Effect.tryPromise({
    try: () => render(page),
    catch: (cause) => new RenderError({ cause }),
  })

  // This measures time until Astro returns its Response, excluding stream consumption.
  timing.push("astro;dur=" + (performance.now() - pageDone).toFixed(1))
  const headers = new Headers(rendered.headers)
  headers.append("Server-Timing", timing.join(", "))
  headers.delete("cache-tag")
  for (const name of CDN_POLICY_HEADERS) {
    headers.delete(name)
  }
  if (!eligible || !publicResponse(rendered)) {
    headers.set("Cache-Control", "no-store")
  } else {
    // Replace any origin policy so stale-while-revalidate never leaks.
    headers.set("Cache-Control", PUBLIC_CACHE_CONTROL)
    headers.set("Cache-Tag", cacheTags(route))
  }
  return new Response(rendered.body, {
    status: rendered.status,
    statusText: rendered.statusText,
    headers,
  })
})

export async function serveArchive(
  bucket: ArchiveBucket | null | undefined,
  request: Request,
  render: (page: ArchivePage) => Promise<Response>,
): Promise<Response | undefined> {
  return Effect.runPromise(
    serveArchiveEffect(bucket, request, render).pipe(
      Effect.catch((error) =>
        Effect.logError(error).pipe(Effect.as(unavailable())),
      ),
    ),
  )
}
