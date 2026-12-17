import type { APIRoute } from "astro"
import { cache, env } from "cloudflare:workers"
import { timingSafeEqual } from "node:crypto"

export const prerender = false

const reply = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } })

// Only the prototype stack supplies this secret. Never accept a tag, prefix
// or Worker identifier from the caller.
export const POST: APIRoute = async ({ request }) => {
  const secret = env.API_ARCHIVE_PURGE_SECRET
  if (!secret) {
    return reply(404)
  }
  const encoder = new TextEncoder()
  const expected = encoder.encode("Bearer " + secret)
  const provided = encoder.encode(request.headers.get("authorization") ?? "")
  if (
    expected.length !== provided.length ||
    !timingSafeEqual(expected, provided)
  ) {
    return reply(403)
  }
  try {
    const result = await cache.purge({ tags: ["api-archive"] })
    return reply(result.success ? 204 : 503)
  } catch {
    return reply(503)
  }
}
