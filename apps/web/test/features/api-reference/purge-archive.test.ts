import type { APIContext } from "astro"
import { assert, test, vi } from "vite-plus/test"
import { POST } from "../../../src/features/api-reference/purge-archive"

const workers = vi.hoisted(() => ({
  env: { API_ARCHIVE_PURGE_SECRET: "" },
  cache: { purge: vi.fn() },
}))
vi.mock("cloudflare:workers", () => workers)

async function purge(authorization: string) {
  const request = new Request(
    "https://preview.example/_internal/purge-api-archive?tag=other",
    {
      method: "POST",
      headers: { authorization },
    },
  )
  const response = await POST({ request } as APIContext)
  assert.equal(response.headers.get("cache-control"), "no-store")
  return response.status
}

test("only a configured preview secret permits purging the fixed archive tag", async () => {
  assert.equal(await purge("Bearer secret"), 404)
  workers.env.API_ARCHIVE_PURGE_SECRET = "secret"
  assert.equal(await purge(""), 403)
  assert.equal(await purge("Bearer forged"), 403)
  assert.equal(workers.cache.purge.mock.calls.length, 0)
  workers.cache.purge.mockResolvedValueOnce({ success: true })
  assert.equal(await purge("Bearer secret"), 204)
  assert.deepEqual(workers.cache.purge.mock.calls, [
    [{ tags: ["api-archive"] }],
  ])
  workers.cache.purge.mockResolvedValueOnce({ success: false })
  assert.equal(await purge("Bearer secret"), 503)
  workers.cache.purge.mockRejectedValueOnce(new Error("unavailable"))
  assert.equal(await purge("Bearer secret"), 503)
})
