import type * as Astro from "astro"
import * as Workers from "cloudflare:workers"
import * as Effect from "effect/Effect"
import { ARCHIVE_ROUTE_PATTERN } from "./archive-entry"
import { serveArchive } from "./archive"
import { serve, type Bucket } from "./serve"

declare const __API_REFERENCE_WEBSITE_REVISION__: string | undefined

export interface ArchiveMiddlewareContext {
  readonly isPrerendered: boolean
  readonly routePattern: string
  readonly request: Request
  readonly url: URL
  readonly locals: object
}

export type ArchiveServeFn<TBucket = Bucket, TPage = unknown> = (
  bucket: TBucket | undefined,
  request: Request,
  websiteRevision: string,
  render: (page: TPage) => Promise<Response>,
) => Promise<Response | undefined>

export type ArchiveFallbackFn = (
  bucket: Bucket | undefined,
  pathname: string,
  head: boolean,
) => Promise<Response>

export interface ArchiveMiddlewareDependencies<
  TBucket extends Bucket = Bucket,
  TPage = unknown,
> {
  readonly getBucket: () => TBucket | undefined
  readonly getWebsiteRevision: () => string | undefined
  readonly serveArchive: ArchiveServeFn<TBucket, TPage>
  readonly serveFallback?: ArchiveFallbackFn | undefined
}

export function readBuildWebsiteRevision(): string | undefined {
  const value =
    typeof __API_REFERENCE_WEBSITE_REVISION__ === "string"
      ? __API_REFERENCE_WEBSITE_REVISION__.trim()
      : ""
  return value.length > 0 ? value : undefined
}

export const serveLegacyFallback: ArchiveFallbackFn = (
  bucket,
  pathname,
  head,
) =>
  Effect.runPromise(
    serve(bucket, pathname, head).pipe(
      Effect.catch((error) =>
        Effect.logError(error).pipe(
          Effect.as(new Response(null, { status: 503 })),
        ),
      ),
    ),
  )

const unavailable = () =>
  new Response(null, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  })

export function createArchiveMiddleware<
  TBucket extends Bucket = Bucket,
  TPage = unknown,
>(
  deps: ArchiveMiddlewareDependencies<TBucket, TPage>,
): (
  context: ArchiveMiddlewareContext,
  next: () => Promise<Response>,
) => Promise<Response> {
  const fallback = deps.serveFallback ?? serveLegacyFallback
  return async (context, next) => {
    if (
      context.isPrerendered ||
      context.routePattern !== ARCHIVE_ROUTE_PATTERN
    ) {
      return next()
    }
    const { method } = context.request
    if (method !== "GET" && method !== "HEAD") {
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      })
    }
    const websiteRevision = deps.getWebsiteRevision()
    if (!websiteRevision) {
      console.error(
        "API_REFERENCE_JSON_ARCHIVES middleware is missing build-time WEBSITE_REVISION",
      )
      return unavailable()
    }
    const bucket = deps.getBucket()
    try {
      const response = await deps.serveArchive(
        bucket,
        context.request,
        websiteRevision,
        async (page) => {
          Object.assign(context.locals, { apiArchive: page })
          return next()
        },
      )
      if (response !== undefined) {
        return response
      }
    } catch (error) {
      console.error("Failed to serve JSON API archive", error)
      return unavailable()
    }
    return fallback(bucket, context.url.pathname, method === "HEAD")
  }
}

const defaultMiddleware = createArchiveMiddleware({
  getBucket: () => Workers.env.API_REFERENCE,
  getWebsiteRevision: readBuildWebsiteRevision,
  serveArchive,
})

export const onRequest: Astro.MiddlewareHandler = (context, next) =>
  defaultMiddleware(context, next)
