import type * as Astro from "astro"

export const ARCHIVE_ROUTE_PATTERN =
  "/docs/[version]/api/releases/[release]/[...path]"

export const onRequest: Astro.MiddlewareHandler = async (context, next) => {
  if (context.isPrerendered || context.routePattern !== ARCHIVE_ROUTE_PATTERN) {
    return next()
  }
  const middleware = await import("./archive-middleware")
  const response = await middleware.onRequest(context, next)
  return response ?? next()
}
