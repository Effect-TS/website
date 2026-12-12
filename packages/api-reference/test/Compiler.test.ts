import { assert, layer } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, FileSystem, Path } from "effect"
import {
  digest,
  objectKey,
  readDocument,
  layerLocal,
} from "../src/Artifacts.ts"
import { compile } from "../src/Compiler.ts"
import { loadDataset } from "../src/Dataset.ts"
import { releaseEntries } from "../src/Release.ts"

const snapshot = Effect.fnUntraced(function* (
  dir: string,
  revision: string,
  id: number,
  name = "map",
) {
  const fs = yield* FileSystem.FileSystem
  const { join } = yield* Path.Path
  const pkg = join(dir, "v4/effect")
  yield* fs.makeDirectory(pkg, { recursive: true })
  const bytes = JSON.stringify({
    schemaVersion: "2.0",
    variant: "project",
    id,
    name: "effect",
    kind: 1,
    flags: {},
    children: [
      {
        id: id + 1,
        name: "Array",
        kind: 2,
        flags: {},
        variant: "declaration",
        children: [
          {
            id: id + 2,
            name,
            kind: 64,
            variant: "declaration",
            flags: {},
            sources: [
              {
                url: `https://github.com/Effect-TS/effect/blob/${revision}/packages/effect/src/Array.ts#L20`,
              },
            ],
            comment: {
              summary: [{ kind: "text", text: "See module:Array.map" }],
            },
          },
        ],
      },
    ],
  })
  yield* fs.writeFileString(join(pkg, "Array.json"), bytes)
  const info = { version: "4.2.1", name: "effect" }
  yield* fs.writeFileString(
    join(dir, "v4/manifest.json"),
    JSON.stringify({
      datasetSchemaVersion: 1,
      channel: "v4",
      typedocSchemaVersion: "2.0",
      revision,
      typedocVersion: "0.28.20",
      packages: [{ ...info, manifest: "effect/manifest.json" }],
    }),
  )
  yield* fs.writeFileString(
    join(pkg, "manifest.json"),
    JSON.stringify({
      ...info,
      channel: "v4",
      revision,
      schemaVersion: 3,
      description: "Core",
      npmUrl: "https://npmjs.com/package/effect",
      sourceUrl: "https://github.com/Effect-TS/effect",
      barrels: [],
      modules: [
        {
          export: "./Array",
          source: "src/Array.ts",
          json: "Array.json",
          sha256: digest(bytes),
        },
      ],
    }),
  )
})

layer(NodeServices.layer)("Compiler", (it) => {
  it.effect(
    "links before removing ids, reuses across revisions and repairs corrupt objects",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        yield* Effect.gen(function* () {
          yield* snapshot(dir, "a".repeat(40), 10)
          const a = yield* compile(dir)
          const warm = yield* compile(dir)
          assert.equal(warm.stats.hits, 1)
          assert.equal(warm.stats.dataset, a.stats.dataset)
          yield* snapshot(dir, "b".repeat(40), 200)
          const b = yield* compile(dir)
          assert.equal(b.stats.written, 0)
          assert.notEqual(a.stats.dataset, b.stats.dataset)
          const manifest = yield* loadDataset(b.stats.dataset)
          const entry = (yield* releaseEntries(manifest.entries, "4.2.1"))[0]!
          assert.equal(
            (yield* Effect.flip(releaseEntries(manifest.entries, "4.2.0")))
              ._tag,
            "ReleaseMismatch",
          )
          assert.equal(entry.digest, a.manifest.entries[0]!.digest)
          const path = join(dir, objectKey(entry.digest))
          const bytes = yield* fs.readFileString(path)
          assert.notInclude(bytes, "b".repeat(40))
          assert.notInclude(bytes, '"id"')
          const declaration = (yield* readDocument(
            entry,
            "/docs/v4/api/releases/4.2.1",
          )).groups[0]!.declarations[0]!
          assert.include(
            declaration.commentHtml!,
            'href="/docs/v4/api/releases/4.2.1/effect/Array#map"',
          )
          assert.include(declaration.sourceUrl!, "b".repeat(40))
          yield* fs.writeFileString(path, "{}")
          assert.equal(
            (yield* Effect.flip(readDocument(entry)))._tag,
            "IntegrityError",
          )
          assert.equal((yield* compile(dir)).stats.hits, 0)
          assert.equal(yield* fs.readFileString(path), bytes)
          yield* snapshot(dir, "b".repeat(40), 200, "flatMap")
          assert.notEqual(
            (yield* compile(dir)).manifest.entries[0]!.digest,
            entry.digest,
          )
        }).pipe(Effect.provide(layerLocal(dir)))
      }),
  )
})
