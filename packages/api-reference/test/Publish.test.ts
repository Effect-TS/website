import { HttpClient, HttpClientResponse } from "effect/http"
import { assert, it as test, layer } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { ConfigProvider, Effect, FileSystem, Path } from "effect"
import {
  StorageError,
  layerR2,
  prepareRender,
  publishRender,
  PublicationStore,
} from "../src/Publish.ts"
import { digest } from "../src/Artifacts.ts"
import { type Catalog, pageKey } from "../src/Release.ts"

layer(NodeServices.layer)("Publish", (it) => {
  it.effect(
    "only verified releases become visible and published releases are immutable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const release = "4.2.1"
        const base = "docs/v4/api/releases/" + release
        const entry = {
          id: "v4/effect/Array",
          digest: digest("a"),
          data: {
            version: "v4",
            packageSlug: "effect",
            modulePath: "Array",
            revision: "a".repeat(40),
            packageVersion: release,
            packageName: "effect",
            packageSourceUrl: "",
            packageNpmUrl: "",
            packageDescription: "",
            packageModuleCount: 1,
          },
        }
        let catalog: Catalog = { releases: {}, current: "b".repeat(64) }
        let fail = true
        let commits = 0
        const staged = new Set<string>()
        const store = PublicationStore.of({
          catalog: () => Effect.sync(() => ({ value: catalog, etag: "old" })),
          stage: Effect.fnUntraced(function* (key: string) {
            if (fail && key.includes("Array/"))
              return yield* new StorageError({ key, operation: "stage" })
            staged.add(key)
          }),
          commit: (_, value, etag) =>
            Effect.sync(() => {
              assert.equal(etag, "old")
              commits++
              catalog = value
            }),
        })
        const publish = publishRender(dir, "v4").pipe(
          Effect.provideService(PublicationStore, store),
        )
        yield* fs.makeDirectory(join(dir, "api-assets"))
        yield* fs.writeFileString(join(dir, "api-assets/app.js"), "app")
        for (const path of [base, base + "/effect", base + "/effect/Array"]) {
          yield* fs.makeDirectory(join(dir, path), { recursive: true })
          yield* fs.writeFileString(join(dir, path, "index.html"), path)
        }
        yield* prepareRender(dir, [entry], release)
        assert.equal((yield* Effect.flip(publish))._tag, "StorageError")
        assert.equal(commits, 0)
        fail = false
        const id = yield* publish
        assert.equal(catalog.current, "b".repeat(64))
        assert.equal(catalog.releases[release], id)
        assert.isTrue(
          staged.has(pageKey(catalog, "v4", "releases/4.2.1/effect/Array")!),
        )
        assert.isUndefined(
          pageKey(catalog, "v3", "releases/4.2.1/effect/Array"),
        )
        assert.isUndefined(pageKey(catalog, "v4", "releases/4.2.0"))
        assert.isUndefined(pageKey(catalog, "v4", "../catalog"))
        assert.equal(yield* publish, id)
        yield* fs.writeFileString(join(dir, base, "index.html"), "changed")
        yield* prepareRender(dir, [entry], release)
        assert.equal((yield* Effect.flip(publish))._tag, "ImmutableRelease")
        assert.equal(commits, 1)
      }),
  )
})

const config = ConfigProvider.fromUnknown({
  CLOUDFLARE_ACCOUNT_ID: "test",
  API_REFERENCE_BUCKET: "docs",
  R2_ACCESS_KEY_ID: "example",
  R2_SECRET_ACCESS_KEY: "example",
})

test.effect(
  "R2 checks pre-existing bytes and rejects a stale catalog etag",
  () =>
    Effect.gen(function* () {
      const store = yield* PublicationStore
      const key = "catalog/v4.json"
      const { value, etag } = yield* store.catalog(key)
      assert.equal(etag, '"previous"')
      const bytes = new TextEncoder().encode("existing")
      yield* store.stage("api-assets/app.js", bytes, digest(bytes))
      const failed = yield* Effect.flip(
        store.stage("api-assets/app.js", bytes, digest("different")),
      )
      assert.equal(failed._tag, "IntegrityError")
      const conflict = yield* Effect.flip(store.commit(key, value, etag))
      assert.equal(conflict._tag, "CatalogConflict")
    }).pipe(
      Effect.provide(layerR2),
      Effect.provideService(ConfigProvider.ConfigProvider, config),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.sync(() => {
            assert.match(request.headers.authorization!, /^AWS4-HMAC-SHA256 /)
            const catalog = url.pathname === "/docs/catalog/v4.json"
            if (request.method === "PUT") {
              assert.equal(
                catalog
                  ? request.headers["if-match"]
                  : request.headers["if-none-match"],
                catalog ? '"previous"' : "*",
              )
              assert.equal(request.body._tag, "Uint8Array")
              return HttpClientResponse.fromWeb(
                request,
                new Response(null, { status: 412 }),
              )
            }
            return HttpClientResponse.fromWeb(
              request,
              catalog
                ? Response.json(
                    { releases: {} },
                    { headers: { etag: '"previous"' } },
                  )
                : new Response("existing"),
            )
          }),
        ),
      ),
    ),
)
