import { assert, it as test, layer } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import {
  layerObjectStore,
  Publisher,
  layer as layerPublisher,
  PublicationStore,
} from "../src/Publish.ts"
import { ObjectStore, StorageError } from "../src/ObjectStore.ts"
import { GitHub } from "../src/GitHub.ts"
import { CommandRunner } from "../src/Process.ts"
import { Manifest } from "../src/Dataset.ts"
import { RenderId, type Catalog, pageKey } from "@website/domain/ApiReference"
import { digest } from "../src/Digest.ts"

layer(NodeServices.layer)("Publish", (it) => {
  it.effect(
    "only verified releases become visible and repairs require the previous render ID",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const release = "4.2.1"
        const base = "docs/v4/api/releases/" + release
        const revision = "a".repeat(40)
        const { channels } = yield* Schema.decodeEffect(Manifest)({
          format: 3,
          channels: {
            v4: {
              repository: "Effect-TS/effect",
              revision,
              release,
              packages: [
                {
                  name: "effect",
                  slug: "effect",
                  version: release,
                  description: "",
                  source: { directory: "packages/effect" },
                  npmUrl: "",
                  modules: [{ path: "Array", digest: digest("a") }],
                },
              ],
            },
          },
        })
        let catalog: Catalog = {
          releases: {},
          current: RenderId.make("b".repeat(64)),
        }
        let fail = true
        let commits = 0
        const staged = new Set<string>()
        const store = PublicationStore.of({
          catalog: () => Effect.sync(() => ({ value: catalog, etag: "old" })),
          stage: Effect.fnUntraced(function* (key: string) {
            if (fail && key.includes("Array/")) {
              return yield* new StorageError({ key, operation: "stage" })
            }
            staged.add(key)
          }),
          commit: (_, value, etag) =>
            Effect.sync(() => {
              assert.equal(etag, "old")
              commits++
              catalog = value
            }),
        })
        const runner = yield* CommandRunner.make
        let target = "e".repeat(40)
        const github = yield* GitHub.make.pipe(
          Effect.provideService(CommandRunner, {
            ...runner,
            run: () => Effect.succeed(target + "\trefs/tags/effect@4.2.1\n"),
          }),
        )
        const publisher = yield* Publisher.pipe(Effect.provide(layerPublisher))
        const publishWith = (expected: string | undefined) =>
          publisher
            .publishRender(dir, "v4", expected)
            .pipe(
              Effect.provideService(PublicationStore, store),
              Effect.provideService(GitHub, github),
            )
        const publish = publishWith(undefined)
        yield* fs.makeDirectory(join(dir, "api-assets"))
        yield* fs.writeFileString(join(dir, "api-assets/app.js"), "app")
        for (const path of [base, base + "/effect", base + "/effect/Array"]) {
          yield* fs.makeDirectory(join(dir, path), { recursive: true })
          yield* fs.writeFileString(join(dir, path, "index.html"), path)
        }
        yield* publisher.prepareRender(dir, channels, release)
        assert.equal((yield* Effect.flip(publish))._tag, "InvalidReleaseTag")
        assert.equal(staged.size, 0)
        target = revision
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
        yield* publisher.prepareRender(dir, channels, release)
        assert.equal((yield* Effect.flip(publish))._tag, "ImmutableRelease")
        assert.equal(commits, 1)
        const repair = publishWith(id)
        fail = true
        assert.equal((yield* Effect.flip(repair))._tag, "StorageError")
        assert.equal(catalog.releases[release], id)
        fail = false
        const updated = yield* repair
        assert.notEqual(updated, id)
        assert.equal(catalog.releases[release], updated)
        assert.equal(catalog.current, "b".repeat(64))
        assert.equal((yield* Effect.flip(repair))._tag, "CatalogConflict")
        assert.equal(commits, 2)
      }),
  )
})

test.effect(
  "checks existing bytes and rejects stale or competing catalog writes",
  () =>
    Effect.gen(function* () {
      const key = "catalog/v4.json"
      const bytes = new TextEncoder().encode("existing")
      const objects = new Map<string, Uint8Array>([
        ["api-assets/app.js", bytes],
      ])
      const objectStore = ObjectStore.of({
        getObject: (key) =>
          Effect.sync(() =>
            Option.map(Option.fromUndefinedOr(objects.get(key)), (bytes) => ({
              bytes,
              etag: '"current"',
            })),
          ),
        putObjectIfAbsent: (key, bytes) =>
          Effect.sync(() => {
            if (objects.has(key)) {
              return false
            }
            objects.set(key, bytes)
            return true
          }),
        putObjectIfMatch: (key, bytes, etag) =>
          Effect.sync(() => {
            if (etag !== '"current"') {
              return false
            }
            objects.set(key, bytes)
            return true
          }),
      })
      const store = yield* PublicationStore.pipe(
        Effect.provide(layerObjectStore),
        Effect.provideService(ObjectStore, objectStore),
      )
      const empty = yield* store.catalog(key)
      assert.deepEqual(empty, { value: { releases: {} } })
      yield* store.commit(key, empty.value, empty.etag)
      assert.equal(
        (yield* Effect.flip(store.commit(key, empty.value)))._tag,
        "CatalogConflict",
      )
      const { value, etag } = yield* store.catalog(key)
      assert.equal(etag, '"current"')
      assert.equal(
        (yield* Effect.flip(store.commit(key, value, '"stale"')))._tag,
        "CatalogConflict",
      )
      const updated = { ...value, current: RenderId.make("b".repeat(64)) }
      yield* store.commit(key, updated, etag)
      assert.deepEqual((yield* store.catalog(key)).value, updated)
      yield* store.stage("api-assets/app.js", bytes, digest(bytes))
      const changed = new TextEncoder().encode("different")
      const failed = yield* Effect.flip(
        store.stage("api-assets/app.js", changed, digest(changed)),
      )
      assert.equal(failed._tag, "IntegrityError")
      yield* store.stage("api-assets/new.js", changed, digest(changed))
      assert.deepEqual(objects.get("api-assets/new.js"), changed)
    }),
)
