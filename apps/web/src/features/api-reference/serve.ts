import type { APIRoute } from "astro"
import { env } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Catalog, pageKey } from "@website/api-reference/Release"

export interface Bucket {
  get(key: string): Promise<{
    body: ReadableStream<Uint8Array>
    text(): Promise<string>
    httpEtag: string
  } | null>
}

class BucketError extends Schema.TaggedError<BucketError>()("BucketError", {
  key: Schema.String,
  cause: Schema.Defect(),
}) {}

const getObject = (bucket: Bucket, key: string) =>
  Effect.tryPromise({
    try: () => bucket.get(key),
    catch: (cause) => new BucketError({ key, cause }),
  })
const decodeCatalog = Schema.decodeEffect(Schema.fromJsonString(Catalog))
const readCatalog = Effect.fn("ApiReference.readCatalog")(function* (
  bucket: Bucket | undefined,
  channel: string,
) {
  const key = "catalog/" + channel + ".json"
  const object = bucket && (yield* getObject(bucket, key))
  if (!object) return { releases: {} }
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
export const serve = Effect.fn("ApiReference.serve")(function* (
  bucket: Bucket | undefined,
  pathname: string,
  head: boolean,
) {
  let key: string | undefined
  const asset = pathname.startsWith("/api-assets/")
  if (asset) {
    if (!/^\/api-assets\/[\w./-]+$/.test(pathname) || pathname.includes(".."))
      return missing()
    key = pathname.slice(1)
  } else {
    const match = /^\/docs\/(v[34])\/api(?:\/(.*))?$/.exec(pathname)
    const channel = match?.[1]
    if (!channel) return missing()
    const path = match?.[2] ?? ""
    const catalog = yield* readCatalog(bucket, channel)
    if (path === "releases.json") {
      const versions = Object.keys(catalog.releases).sort((a, b) =>
        b.localeCompare(a, "en", { numeric: true }),
      )
      return Response.json(versions, {
        headers: { "Cache-Control": "public, max-age=60" },
      })
    }
    key = pageKey(catalog, channel, path)
  }
  if (!key || !bucket) return missing()
  const object = yield* getObject(bucket, key)
  if (!object) return missing()
  if (head)
    yield* Effect.tryPromise({
      try: () => object.body.cancel(),
      catch: (cause) => new BucketError({ key, cause }),
    })
  return new Response(head ? null : object.body, {
    headers: {
      "Content-Type":
        types[key.split(".").at(-1) ?? ""] ?? "application/octet-stream",
      "Cache-Control": asset
        ? "public, max-age=31536000, immutable"
        : "public, max-age=60",
      ETag: object.httpEtag,
    },
  })
})

export const GET: APIRoute = ({ url, request }) =>
  Effect.runPromise(
    serve(env.API_REFERENCE, url.pathname, request.method === "HEAD").pipe(
      Effect.catch((error) =>
        Effect.logError(error).pipe(
          Effect.as(new Response(null, { status: 503 })),
        ),
      ),
    ),
  )
export const HEAD = GET
