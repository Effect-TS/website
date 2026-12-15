import * as HttpClientError from "effect/http/HttpClientError"
import { assert, it } from "@effect/vitest"
import { ConfigProvider, Effect, Option } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { ObjectStore, layerR2 } from "../src/ObjectStore.ts"

const config = ConfigProvider.fromUnknown({
  CLOUDFLARE_ACCOUNT_ID: "test",
  API_REFERENCE_BUCKET: "docs",
  R2_ACCESS_KEY_ID: "example",
  R2_SECRET_ACCESS_KEY: "example",
})

const makeR2 = (client: HttpClient.HttpClient) =>
  ObjectStore.pipe(
    Effect.provide(layerR2),
    Effect.provideService(ConfigProvider.ConfigProvider, config),
    Effect.provideService(HttpClient.HttpClient, client),
  )

it.effect(
  "signs encoded object keys, preserves bytes and distinguishes conditional writes",
  () =>
    Effect.gen(function* () {
      const key = "api-assets/a #%.js"
      const bytes = new Uint8Array([0, 128, 255])
      const r2 = yield* makeR2(
        HttpClient.make((request, url) =>
          Effect.sync(() => {
            assert.equal(
              url.href,
              "https://test.r2.cloudflarestorage.com/docs/api-assets/a%20%23%25.js",
            )
            assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256 /)
            if (request.method === "GET") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(bytes, { headers: { etag: '"version"' } }),
              )
            }
            assert.equal(request.method, "PUT")
            assert.equal(request.body._tag, "Uint8Array")
            if (request.body._tag === "Uint8Array") {
              assert.deepEqual(request.body.body, bytes)
            }
            if (request.headers["if-none-match"] === "*") {
              assert.include(request.headers.authorization, "if-none-match")
              return HttpClientResponse.fromWeb(
                request,
                new Response(null, { status: 412 }),
              )
            }
            assert.equal(request.headers["if-match"], '"version"')
            assert.include(request.headers.authorization, "if-match")
            return HttpClientResponse.fromWeb(request, new Response(null))
          }),
        ),
      )
      assert.isFalse(yield* r2.putObjectIfAbsent(key, bytes))
      assert.deepEqual(
        yield* r2.getObject(key),
        Option.some({ bytes, etag: '"version"' }),
      )
      assert.isTrue(yield* r2.putObjectIfMatch(key, bytes, '"version"'))
    }),
)

it.effect(
  "handles missing reads and failed preconditions only for the corresponding operation",
  () =>
    Effect.gen(function* () {
      const r2 = yield* makeR2(
        HttpClient.make((request, url) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status: url.pathname.endsWith("missing") ? 404 : 412,
              }),
            ),
          ),
        ),
      )
      assert.isTrue(Option.isNone(yield* r2.getObject("missing")))
      assert.equal((yield* Effect.flip(r2.getObject("conflict"))).status, 412)
      assert.equal(
        (yield* Effect.flip(r2.putObjectIfAbsent("missing", new Uint8Array())))
          .status,
        404,
      )
      assert.isFalse(
        yield* r2.putObjectIfMatch("conflict", new Uint8Array(), '"old"'),
      )
    }),
)

it.live("replays a signed conditional upload after a transient failure", () =>
  Effect.gen(function* () {
    let attempts = 0
    const bytes = new Uint8Array([1, 2, 3])
    const r2 = yield* makeR2(
      HttpClient.make((request) =>
        Effect.sync(() => {
          assert.include(request.headers.authorization, "if-none-match")
          assert.equal(request.headers["if-none-match"], "*")
          assert.equal(request.body._tag, "Uint8Array")
          if (request.body._tag === "Uint8Array") {
            assert.deepEqual(request.body.body, bytes)
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: ++attempts === 1 ? 503 : 200 }),
          )
        }),
      ),
    )
    assert.isTrue(yield* r2.putObjectIfAbsent("api-assets/app.js", bytes))
    assert.equal(attempts, 2)
  }),
)

it.effect(
  "reports HTTP failure reasons without retaining the signed request",
  () =>
    Effect.gen(function* () {
      const r2 = yield* makeR2(
        HttpClient.make((request) =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.InvalidUrlError({ request }),
            }),
          ),
        ),
      )
      const failure = yield* Effect.flip(r2.getObject("catalog/v4.json"))
      assert.equal(failure.operation, "GET")
      assert.equal(failure.cause, "InvalidUrlError")
      assert.notInclude(JSON.stringify(failure), "AWS4-HMAC-SHA256")
    }),
)
