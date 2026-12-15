import type * as Astro from "astro"
import * as Workers from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as ApiReference from "@website/domain/ApiReference"

export interface BucketObject {
  readonly body: ReadableStream<Uint8Array>
  readonly text: () => Promise<string>
  readonly httpEtag: string
}

export interface Bucket {
  readonly get: (key: string) => Promise<BucketObject | null>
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
  channel: string,
  head: boolean,
) {
  const versions = Object.keys(catalog.releases)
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
    return releaseList(catalog, channel, head)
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
    serve(
      Workers.env.API_REFERENCE,
      url.pathname,
      request.method === "HEAD",
    ).pipe(
      Effect.catch((error) =>
        Effect.logError(error).pipe(
          Effect.as(new Response(null, { status: 503 })),
        ),
      ),
    ),
  )
export const HEAD = GET
