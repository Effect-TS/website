import type * as Astro from "astro"
import * as Workers from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as ApiReference from "@website/domain/ApiReference"

declare const __API_REFERENCE_JSON_ARCHIVES__: boolean | undefined

const ARCHIVE_PREFIX = "archive/v1"

export interface BucketObject {
  readonly body: ReadableStream<Uint8Array>
  readonly text: () => Promise<string>
  readonly httpEtag: string
}

export interface BucketListOptions {
  readonly prefix?: string | undefined
  readonly cursor?: string | undefined
  readonly delimiter?: string | undefined
  readonly limit?: number | undefined
}

export interface BucketListResult {
  readonly objects: ReadonlyArray<{ readonly key: string }>
  readonly truncated: boolean
  readonly cursor?: string | undefined
}

export interface Bucket {
  readonly get: (key: string) => Promise<BucketObject | null>
  readonly put?: ((key: string, value: string) => Promise<unknown>) | undefined
  readonly list?:
    | ((options?: BucketListOptions) => Promise<BucketListResult>)
    | undefined
}

export interface ServeOptions {
  readonly jsonArchives?: boolean | undefined
}

export function isJsonArchivesEnabled(): boolean {
  return (
    typeof __API_REFERENCE_JSON_ARCHIVES__ === "boolean" &&
    __API_REFERENCE_JSON_ARCHIVES__
  )
}

class BucketError extends Schema.TaggedError<
  BucketError,
  { readonly brand: unique symbol }
>()("BucketError", {
  key: Schema.String,
  cause: Schema.Defect(),
}) {}

const getObject = (bucket: Bucket, key: string) =>
  Effect.tryPromise({
    try: () => bucket.get(key),
    catch: (cause) => new BucketError({ key, cause }),
  })
const decodeCatalog = Schema.decodeEffect(
  Schema.fromJsonString(ApiReference.Catalog),
)
const readCatalog = Effect.fn("ApiReference.readCatalog")(function* (
  bucket: Bucket | undefined,
  channel: string,
) {
  const key = "catalog/" + channel + ".json"
  const object = bucket && (yield* getObject(bucket, key))
  if (!object) {
    return { releases: {} }
  }
  const bytes = yield* Effect.tryPromise({
    try: () => object.text(),
    catch: (cause) => new BucketError({ key, cause }),
  })
  return yield* decodeCatalog(bytes)
})

function parsePointerRelease(
  prefix: string,
  channel: string,
  key: string,
): string | undefined {
  if (!key.startsWith(prefix) || !key.endsWith(".json")) {
    return undefined
  }
  const release = key.slice(prefix.length, -".json".length)
  if (release.length === 0 || release.includes("/")) {
    return undefined
  }
  return ReleaseVersion.belongsTo(channel, release) ? release : undefined
}

const readJsonArchiveReleases = Effect.fn(
  "ApiReference.readJsonArchiveReleases",
)(function* (bucket: Bucket | undefined, channel: string) {
  const list = bucket?.list
  if (!list) {
    return [] as ReadonlyArray<string>
  }
  const prefix = `${ARCHIVE_PREFIX}/${channel}/`
  const releases: Array<string> = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined = undefined

  for (;;) {
    const page = yield* Effect.tryPromise({
      try: () =>
        list.call(bucket, {
          prefix,
          delimiter: "/",
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      catch: (cause) => new BucketError({ key: prefix, cause }),
    })

    for (const object of page.objects) {
      const release = parsePointerRelease(prefix, channel, object.key)
      if (release !== undefined) {
        releases.push(release)
      }
    }

    if (!page.truncated) {
      return releases
    }
    if (!page.cursor || seenCursors.has(page.cursor)) {
      return yield* new BucketError({
        key: prefix,
        cause: new Error(`Invalid pagination cursor while listing ${prefix}`),
      })
    }
    seenCursors.add(page.cursor)
    cursor = page.cursor
  }
})

const types: Record<string, string> = {
  css: "text/css",
  js: "text/javascript",
  svg: "image/svg+xml",
  woff: "font/woff",
  woff2: "font/woff2",
  png: "image/png",
  webp: "image/webp",
  jpg: "image/jpeg",
  html: "text/html; charset=utf-8",
}
const missing = () => new Response(null, { status: 404 })
// Pages and catalogs may change with the current render. Hashed assets are immutable.
const pageCache = "public, max-age=60"
const assetCache = "public, max-age=31536000, immutable"

function releaseList(
  catalog: ApiReference.Catalog,
  jsonReleases: ReadonlyArray<string>,
  channel: string,
  head: boolean,
) {
  const versions = Array.from(
    new Set([...Object.keys(catalog.releases), ...jsonReleases]),
  )
    .filter((value) => ReleaseVersion.belongsTo(channel, value))
    .sort(ReleaseVersion.newestFirst)
  const headers = {
    "Cache-Control": pageCache,
    "Content-Type": "application/json",
  }
  return new Response(head ? null : JSON.stringify(versions), { headers })
}

const streamObject = Effect.fn("ApiReference.streamObject")(function* (
  bucket: Bucket | undefined,
  key: string | undefined,
  head: boolean,
  cacheControl: string,
) {
  if (!key || !bucket) {
    return missing()
  }
  const object = yield* getObject(bucket, key)
  if (!object) {
    return missing()
  }
  if (head) {
    yield* Effect.tryPromise({
      try: () => object.body.cancel(),
      catch: (cause) => new BucketError({ key, cause }),
    })
  }
  return new Response(head ? null : object.body, {
    headers: {
      "Content-Type":
        types[key.split(".").at(-1) ?? ""] ?? "application/octet-stream",
      "Cache-Control": cacheControl,
      ETag: object.httpEtag,
    },
  })
})

/** Read assets directly and resolve page requests through the channel catalog. */
export const serve = Effect.fn("ApiReference.serve")(function* (
  bucket: Bucket | undefined,
  pathname: string,
  head: boolean,
  options?: ServeOptions,
) {
  if (pathname.startsWith("/api-assets/")) {
    if (!/^\/api-assets\/[\w./-]+$/.test(pathname) || pathname.includes("..")) {
      return missing()
    }
    return yield* streamObject(bucket, pathname.slice(1), head, assetCache)
  }
  const match = /^\/docs\/(v[34])\/api(?:\/(.*))?$/.exec(pathname)
  const channel = match?.[1]
  if (!channel) {
    return missing()
  }
  const path = match?.[2] ?? ""
  const catalog = yield* readCatalog(bucket, channel)
  if (path === "releases.json") {
    const jsonReleases =
      options?.jsonArchives === true
        ? yield* readJsonArchiveReleases(bucket, channel)
        : []
    return releaseList(catalog, jsonReleases, channel, head)
  }
  return yield* streamObject(
    bucket,
    ApiReference.pageKey(catalog, channel, path),
    head,
    pageCache,
  )
})

export const GET: Astro.APIRoute = ({ url, request }) =>
  Effect.runPromise(
    serve(Workers.env.API_REFERENCE, url.pathname, request.method === "HEAD", {
      jsonArchives: isJsonArchivesEnabled(),
    }).pipe(
      Effect.catch((error) =>
        Effect.logError(error).pipe(
          Effect.as(new Response(null, { status: 503 })),
        ),
      ),
    ),
  )
export const HEAD = GET
