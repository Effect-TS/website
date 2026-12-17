import { assert, test } from "vite-plus/test"
import {
  PURGE_PATH,
  purgeEndpoint,
  purgePreviewArchive,
} from "../../scripts/purge-preview-archive.ts"

const SECRET = "a".repeat(64)
const URL_OK = "https://effect-website-pr-1638.example.workers.dev"

const settle = (promise: Promise<void>) =>
  promise.then(
    () => undefined,
    (error: Error) => error,
  )

const run = async (statuses: ReadonlyArray<number | Error>) => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  const logs: Array<string> = []
  let sleeps = 0
  const result = await settle(
    purgePreviewArchive({
      workerUrl: URL_OK,
      secret: SECRET,
      attempts: 3,
      fetch: async (input, init) => {
        calls.push({
          url: input instanceof URL ? input.href : JSON.stringify(input),
          init,
        })
        const next = statuses[calls.length - 1]
        if (next instanceof Error) throw next
        return new Response(next === 204 ? null : `body ${SECRET}`, {
          status: next,
        })
      },
      sleep: async () => {
        sleeps++
      },
      log: (message) => logs.push(message),
    }),
  )
  return { result, calls, logs, sleeps }
}

test("posts once with the bearer secret, no body, and redirects refused", async () => {
  const { result, calls, logs } = await run([204])
  assert.isUndefined(result)
  assert.lengthOf(calls, 1)
  assert.equal(calls[0].url, `${URL_OK}${PURGE_PATH}`)
  assert.equal(calls[0].init?.method, "POST")
  assert.equal(calls[0].init?.redirect, "error")
  assert.isUndefined(calls[0].init?.body)
  assert.deepEqual(calls[0].init?.headers, {
    authorization: `Bearer ${SECRET}`,
  })
  assert.notInclude(logs.join("\n"), SECRET)
})

test("retries while the new Worker propagates", async () => {
  const { result, calls, sleeps } = await run([
    401,
    new TypeError("fetch failed"),
    204,
  ])
  assert.isUndefined(result)
  assert.lengthOf(calls, 3)
  assert.equal(sleeps, 2)
})

test("fails closed after the last attempt without leaking the secret", async () => {
  const { result, calls, logs } = await run([500, 200, 403])
  assert.instanceOf(result, Error)
  assert.lengthOf(calls, 3)
  assert.include(result.message, "HTTP 403")
  assert.notInclude(result.message, SECRET)
  assert.notInclude(logs.join("\n"), SECRET)
})

test("rejects anything but a bare https workers.dev URL and a well-formed secret", async () => {
  for (const url of [
    undefined,
    "",
    "not a url",
    "http://x.workers.dev",
    "https://effect.website",
    "https://x.workers.dev.evil.com",
    "https://user:pw@x.workers.dev",
    "https://x.workers.dev:8443",
    "https://x.workers.dev/path",
    "https://x.workers.dev/?q=1",
  ]) {
    assert.throws(() => purgeEndpoint(url), /PREVIEW_WORKER_URL/, String(url))
  }
  assert.equal(purgeEndpoint(`${URL_OK}/`).href, `${URL_OK}${PURGE_PATH}`)

  let called = false
  for (const secret of [undefined, "", "short", `${SECRET} x`]) {
    const error = await settle(
      purgePreviewArchive({
        workerUrl: URL_OK,
        secret,
        fetch: async () => {
          called = true
          return new Response(null, { status: 204 })
        },
      }),
    )
    assert.instanceOf(error, Error)
    assert.match(error.message, /API_ARCHIVE_PURGE_SECRET/)
  }
  assert.isFalse(called)
})
