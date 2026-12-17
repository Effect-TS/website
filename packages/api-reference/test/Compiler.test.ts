import * as TypeDoc from "../src/TypeDoc.ts"
import { assert, layer } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, FileSystem, Path, Schema } from "effect"
import {
  objectKey,
  layerLocal,
  makeLocal,
  ReplaceError,
  storeEntries,
  swapDirectory,
} from "../src/Artifacts.ts"
import { digest } from "../src/Digest.ts"
import * as Compiler from "../src/Compiler.ts"
import * as Dataset from "../src/Dataset.ts"
import * as Process from "../src/Process.ts"
import * as Reflection from "../src/Reflection.ts"

const compile = (
  data: string,
  previous?: Compiler.CompileOptions["previous"],
) =>
  Compiler.Compiler.use((service) => service.compile({ data, previous })).pipe(
    Effect.provide(Compiler.layer),
  )

const snapshot = Effect.fnUntraced(function* (
  dir: string,
  revision: string,
  id: number,
  name = "map",
  modules: ReadonlyArray<readonly [string, string]> = [],
  legacy = false,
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
                fileName: "packages/effect/src/Array.ts",
                line: 20,
                character: 8,
                url: `https://github.com/Effect-TS/effect/blob/${revision}/packages/effect/src/Array.ts#L20`,
              },
            ],
            comment: {
              summary: [
                {
                  kind: "text",
                  text: "See module:Array.map module:Number and ",
                },
                ...["effect", "effect", "typescript"].map((packageName) => ({
                  kind: "inline-tag",
                  tag: "@link",
                  text: "other",
                  target: {
                    packageName,
                    packagePath: "src/Other.ts",
                    qualifiedName: "other",
                  },
                })),
              ],
            },
          },
        ],
      },
    ],
  })
  yield* fs.writeFileString(join(pkg, "Array.json"), bytes)
  const empty = JSON.stringify({
    schemaVersion: "2.0",
    variant: "project",
    id: 1,
    name: "empty",
    kind: 1,
    flags: {},
    children: [],
  })
  yield* fs.writeFileString(join(pkg, "empty.json"), empty)
  const reflection = yield* Schema.decodeEffect(
    Schema.fromJsonString(TypeDoc.ProjectReflection),
  )(bytes)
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
      sourceUrl: `https://github.com/Effect-TS/effect/tree/${revision}/packages/effect`,
      barrels: [],
      modules: [
        {
          export: "./Array",
          source: "src/Array.ts",
          json: "Array.json",
          sha256: digest(bytes),
          fingerprint: legacy ? undefined : TypeDoc.fingerprint(reflection),
        },
        ...modules.map(([name, source]) => ({
          export: "./" + name,
          source,
          json: "empty.json",
          sha256: digest(empty),
        })),
      ],
    }),
  )
})

layer(NodeServices.layer)("Compiler", (it) => {
  it.effect(
    "compiles a cold preview through the CLI without --prune",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const data = path.join(dir, "api-reference")
        yield* snapshot(data, "a".repeat(40), 10)
        const runner = yield* Process.CommandRunner
        const stdout = yield* runner.run(process.execPath, [
          yield* path.fromFileUrl(new URL("../src/cli.ts", import.meta.url)),
          "compile",
          "--data",
          data,
          "--output",
          path.join(dir, "api-compiled"),
        ])
        const stats = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Struct({ dataset: Schema.String })),
        )(stdout)
        assert.match(stats.dataset, /^[0-9a-f]{64}$/)
      }).pipe(Effect.provide(Process.layer)),
    30_000,
  )

  it.effect(
    "distinguishes absent and empty snapshots from incomplete production metadata",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const reflections = yield* Reflection.Reflection
        const missing = yield* Effect.flip(
          reflections.loadEntries(join(dir, "missing")),
        )
        assert.equal(missing.reason._tag, "MissingDataset")
        const empty = yield* Effect.flip(reflections.loadEntries(dir))
        assert.equal(empty.reason._tag, "EmptyDataset")
        yield* snapshot(dir, "a".repeat(40), 10)
        const partial = yield* Effect.flip(
          reflections.loadEntries(dir, ["v3", "v4"]),
        )
        assert.deepEqual(partial.reason, {
          _tag: "MissingChannel",
          channel: "v3",
        })
        assert.lengthOf(yield* reflections.loadEntries(dir), 1)
        yield* fs.remove(join(dir, "v4/effect/manifest.json"))
        const absentPackage = yield* Effect.flip(reflections.loadEntries(dir))
        assert.equal(absentPackage._tag, "PlatformError")
      }).pipe(Effect.provide(Reflection.layer)),
  )

  it.effect(
    "reports the manifest path, schema issue and mismatched field",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const reflections = yield* Reflection.Reflection
        const revision = "a".repeat(40)
        yield* snapshot(dir, revision, 10)
        const file = join(dir, "v4/effect/manifest.json")
        const raw = yield* fs.readFileString(file)
        yield* fs.writeFileString(file, raw.replace(revision, "b".repeat(40)))
        const mismatch = yield* Effect.flip(reflections.loadEntries(dir))
        assert.deepEqual(mismatch.reason, {
          _tag: "ManifestMismatch",
          field: "revision",
          expected: revision,
          actual: "b".repeat(40),
        })
        assert.include(mismatch.message, file)
        yield* fs.writeFileString(
          file,
          raw.replace("Array.json", "../Array.json"),
        )
        const invalid = yield* Effect.flip(reflections.loadEntries(dir))
        assert.equal(invalid.reason._tag, "InvalidManifest")
        assert.include(invalid.message, file)
        assert.include(invalid.message, '["modules"][0]["json"]')
      }).pipe(Effect.provide(Reflection.layer)),
  )

  it.effect(
    "loads metadata independently and verifies reflection bytes before decoding",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const reflections = yield* Reflection.Reflection
        yield* snapshot(dir, "a".repeat(40), 10)
        const file = join(dir, "v4/effect/Array.json")
        const original = yield* fs.readFileString(file)
        yield* fs.remove(file)

        const [entry] = yield* reflections.loadEntries(dir)
        assert.isDefined(entry)
        assert.equal(entry.id, "v4/effect/Array")
        yield* fs.writeFileString(file, "invalid JSON")
        const error = yield* Effect.flip(reflections.loadReflection(entry))
        assert.equal(error._tag, "IntegrityError")
        const malformed = yield* Effect.flip(
          reflections.loadReflection({
            ...entry,
            data: { ...entry.data, reflectionDigest: digest("invalid JSON") },
          }),
        )
        assert.equal(malformed._tag, "ReflectionError")
        assert.include(malformed.message, entry.id)
        assert.include(malformed.message, file)
        const invalid = original.replace(
          '"qualifiedName":"other"',
          '"qualifiedName":42',
        )
        yield* fs.writeFileString(file, invalid)
        const nested = yield* Effect.flip(
          reflections.loadReflection({
            ...entry,
            data: { ...entry.data, reflectionDigest: digest(invalid) },
          }),
        )
        assert.equal(nested._tag, "ReflectionError")
        assert.include(nested.message, entry.id)
        assert.include(nested.message, file)
        assert.include(nested.message, '["target"]["qualifiedName"]')
      }).pipe(Effect.provide(Reflection.layer)),
  )

  it.effect(
    "counts each symbol once across cold, warm, promoted and rejected records",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const out = yield* fs.makeTempDirectoryScoped()
        const setup = (...modules: Array<readonly [string, string]>) =>
          snapshot(dir, "a".repeat(40), 10, "map", modules)
        yield* setup()
        const build = compile(dir).pipe(Effect.provide(layerLocal(dir)))
        const cold = yield* build
        assert.deepEqual(cold.stats.symbols, {
          counts: {
            Resolved: 0,
            Missing: 1,
            Ambiguous: 0,
            InvalidPath: 0,
            External: 1,
          },
          examples: [
            {
              module: "v4/effect/Array",
              status: "Missing",
              target: {
                packageName: "effect",
                packagePath: "src/Other.ts",
                qualifiedName: "other",
              },
            },
          ],
        })
        assert.deepEqual((yield* build).stats.symbols, cold.stats.symbols)
        const previous = yield* makeLocal(dir)
        const promoted = yield* compile(dir, previous).pipe(
          Effect.provide(layerLocal(out)),
        )
        assert.equal(promoted.stats.hits, 1)
        assert.deepEqual(promoted.stats.symbols, cold.stats.symbols)

        const target = ["Other", "src/Other.ts"] as const
        yield* setup(target, ["Alias", "src/Other.ts"])
        const ambiguous = yield* build
        // The cached href is still null, but the reason has changed.
        assert.equal(ambiguous.stats.hits, 1)
        assert.equal(ambiguous.stats.symbols.counts.Ambiguous, 1)
        assert.equal(ambiguous.stats.symbols.examples[0].status, "Ambiguous")
        yield* setup(target)
        const linked = yield* build
        assert.deepEqual(linked.stats.symbols.counts, {
          Resolved: 1,
          External: 1,
          Ambiguous: 0,
          Missing: 0,
          InvalidPath: 0,
        })
        assert.isEmpty(linked.stats.symbols.examples)
      }),
    30_000,
  )

  it.effect(
    "replays missing, resolved and ambiguous lookups independently of unrelated modules",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const build = Effect.fnUntraced(function* (
          ...modules: Array<readonly [string, string]>
        ) {
          yield* snapshot(dir, "a".repeat(40), 10, "map", modules)
          const result = yield* compile(dir).pipe(
            Effect.provide(layerLocal(dir)),
          )
          return {
            hits: result.stats.hits,
            hash: Dataset.moduleEntries(result.manifest.channels)[0].digest,
          }
        })
        const unrelated = ["String", "src/String.ts"] as const
        const number = ["Number", "src/Number.ts"] as const
        const target = ["Other", "src/Other.ts"] as const
        const missing = yield* build()
        assert.deepEqual(yield* build(unrelated), {
          hits: 1,
          hash: missing.hash,
        })
        const linked = yield* build(unrelated, number)
        assert.equal(linked.hits, 1)
        assert.notEqual(linked.hash, missing.hash)
        const resolved = yield* build(unrelated, number, target)
        assert.equal(resolved.hits, 2)
        assert.notEqual(resolved.hash, linked.hash)
        assert.deepEqual(
          yield* build(unrelated, number, target, ["Alias", "src/Other.ts"]),
          { hits: 3, hash: linked.hash },
        )
        assert.deepEqual(yield* build(unrelated, number, target), {
          hits: 3,
          hash: resolved.hash,
        })
        assert.deepEqual(yield* build(), { hits: 0, hash: missing.hash })
      }),
    30_000,
  )
  it.effect(
    "promotes only verified hits and tolerates damaged records and legacy manifests",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const out = yield* fs.makeTempDirectoryScoped()
        yield* snapshot(
          dir,
          "a".repeat(40),
          10,
          "map",
          [["Old", "src/Old.ts"]],
          true,
        )
        yield* compile(dir).pipe(Effect.provide(layerLocal(dir)))
        yield* snapshot(dir, "a".repeat(40), 10, "map", [], true)
        const manifest = join(dir, "v4/effect/manifest.json")
        const legacy = yield* fs.readFileString(manifest)
        yield* fs.writeFileString(
          manifest,
          legacy.replace(
            '"sha256":',
            '"fingerprint":"v2-' + "a".repeat(64) + '","sha256":',
          ),
        )
        const previous = yield* makeLocal(dir)
        const build = compile(dir).pipe(Effect.provide(layerLocal(out)))
        const promoted = yield* compile(dir, previous).pipe(
          Effect.provide(layerLocal(out)),
        )
        assert.equal(promoted.stats.hits, 1)
        assert.equal((yield* build).stats.hits, 1)
        assert.lengthOf(yield* fs.readDirectory(join(out, "objects")), 1)
        const keys = yield* fs.readDirectory(join(out, "inputs"))
        assert.lengthOf(keys, 1)
        const key = join(out, "inputs", keys[0])
        const record = yield* fs.readFileString(key)
        yield* fs.writeFileString(key, record.replace("Array", "Other"))
        assert.equal((yield* build).stats.hits, 0)
        yield* fs.writeFileString(key, "{")
        assert.equal((yield* build).stats.hits, 0)
        assert.equal(yield* fs.readFileString(key), record)
        yield* snapshot(dir, "b".repeat(40), 20, "map", [], true)
        assert.equal((yield* build).stats.hits, 0)
      }),
    30_000,
  )
  it.effect(
    "prunes a restored store to the verified entries the dataset uses",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { dirname, join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const out = join(yield* fs.makeTempDirectoryScoped(), "api-compiled")
        yield* snapshot(dir, "a".repeat(40), 10)
        const build = compile(dir).pipe(Effect.provide(layerLocal(out)))
        yield* build
        const stale = join(out, "objects", digest("stale") + ".json")
        yield* fs.writeFileString(stale, "stale")

        const pruned = yield* Compiler.compilePruned(dir, out)
        assert.equal(pruned.stats.hits, 1)
        assert.isAbove(pruned.stats.written, 0)
        assert.isFalse(yield* fs.exists(stale))
        assert.deepEqual(yield* fs.readDirectory(dirname(out)), [
          "api-compiled",
        ])
        assert.equal((yield* build).stats.hits, 1)
      }),
  )

  it.effect("keeps the previous store when a pruned compilation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { dirname, join } = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped()
      const out = join(yield* fs.makeTempDirectoryScoped(), "api-compiled")
      yield* snapshot(dir, "a".repeat(40), 10)
      yield* compile(dir).pipe(Effect.provide(layerLocal(out)))
      const before = yield* fs.readDirectory(out, { recursive: true })

      const missing = join(dir, "missing")
      yield* Effect.flip(Compiler.compilePruned(missing, out))
      assert.deepEqual(
        (yield* fs.readDirectory(out, { recursive: true })).sort(),
        before.sort(),
      )
      assert.deepEqual(yield* fs.readDirectory(dirname(out)), ["api-compiled"])
    }),
  )

  it.effect(
    "refuses to replace unrelated directories or the working directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { join } = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        yield* snapshot(dir, "a".repeat(40), 10)
        const unrelated = join(yield* fs.makeTempDirectoryScoped(), "project")
        yield* fs.makeDirectory(join(unrelated, "objects"), { recursive: true })
        yield* fs.writeFileString(join(unrelated, "README.md"), "keep")

        const error = yield* Effect.flip(Compiler.compilePruned(dir, unrelated))
        assert.instanceOf(error, ReplaceError)
        assert.match(error.message, /unexpected entries README\.md/)
        assert.equal(
          yield* fs.readFileString(join(unrelated, "README.md")),
          "keep",
        )

        const tree = yield* fs.makeTempDirectoryScoped()
        for (const destination of ["", ".", ".."]) {
          const refused = yield* Effect.flip(
            swapDirectory(tree, destination, storeEntries),
          )
          assert.match(refused.message, /contains the working directory/)
        }
        const file = join(unrelated, "README.md")
        const notDirectory = yield* Effect.flip(
          swapDirectory(tree, file, storeEntries),
        )
        assert.match(notDirectory.message, /expected a directory/)
        assert.isTrue(yield* fs.exists(tree))
      }),
  )

  it.effect("restores the previous tree when promotion fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { join } = yield* Path.Path
      const parent = yield* fs.makeTempDirectoryScoped()
      const destination = join(parent, "api-compiled")
      yield* fs.makeDirectory(join(destination, "objects"), {
        recursive: true,
      })
      yield* fs.writeFileString(join(destination, "objects", "a.json"), "{}")

      const error = yield* Effect.flip(
        swapDirectory(join(parent, "missing"), destination, storeEntries),
      )
      assert.instanceOf(error, ReplaceError)
      assert.match(error.message, /Unable to move the new directory/)
      assert.equal(
        yield* fs.readFileString(join(destination, "objects", "a.json")),
        "{}",
      )
      assert.deepEqual(yield* fs.readDirectory(parent), ["api-compiled"])
    }),
  )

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
          // A hit needs neither the original JSON nor structural validation.
          yield* fs.remove(join(dir, "v4/effect/Array.json"))
          const warm = yield* compile(dir)
          assert.equal(warm.stats.hits, 1)
          assert.equal(warm.stats.dataset, a.stats.dataset)
          yield* snapshot(dir, "b".repeat(40), 200)
          const b = yield* compile(dir)
          assert.equal(b.stats.hits, 1)
          assert.equal(b.stats.written, 0)
          assert.notEqual(a.stats.dataset, b.stats.dataset)
          const dataset = yield* Dataset.Dataset.pipe(
            Effect.provide(Dataset.layer),
          )
          const manifest = yield* dataset.load(b.stats.dataset)
          const selected = yield* Dataset.releaseChannels(manifest, "4.2.1")
          const entry = Dataset.moduleEntries(selected)[0]
          assert.deepEqual(selected.v4.packages[0].modules[0], {
            path: "Array",
            digest: entry.digest,
          })
          assert.equal(selected.v4.revision, "b".repeat(40))
          assert.equal(JSON.stringify(manifest).split("b".repeat(40)).length, 2)
          assert.equal(
            entry.data.packageSourceUrl,
            `https://github.com/Effect-TS/effect/tree/${"b".repeat(40)}/packages/effect`,
          )
          assert.isFalse(
            Schema.is(Dataset.Manifest)({
              ...manifest,
              channels: { v4: { ...selected.v4, release: "4.2.2" } },
            }),
          )
          assert.equal(
            (yield* Effect.flip(Dataset.releaseChannels(manifest, "4.2.0")))
              ._tag,
            "ReleaseMismatch",
          )
          assert.equal(
            entry.digest,
            Dataset.moduleEntries(a.manifest.channels)[0].digest,
          )
          const path = join(dir, objectKey(entry.digest))
          const bytes = yield* fs.readFileString(path)
          assert.notInclude(bytes, "b".repeat(40))
          assert.notInclude(bytes, '"id"')
          const declaration = (yield* dataset.readDocument(
            entry,
            "/docs/v4/api/releases/4.2.1",
          )).groups[0].declarations[0]
          assert.include(
            declaration.commentHtml!,
            'href="/docs/v4/api/releases/4.2.1/effect/Array#map"',
          )
          assert.deepEqual(declaration.location, {
            path: "packages/effect/src/Array.ts",
            line: 20,
            character: 8,
          })
          assert.equal(
            declaration.sourceUrl,
            `https://github.com/Effect-TS/effect/blob/${"b".repeat(40)}/packages/effect/src/Array.ts#L20`,
          )
          yield* fs.writeFileString(path, "{}")
          assert.equal(
            (yield* Effect.flip(dataset.readDocument(entry)))._tag,
            "IntegrityError",
          )
          assert.equal((yield* compile(dir)).stats.hits, 0)
          assert.equal(yield* fs.readFileString(path), bytes)
          yield* snapshot(dir, "b".repeat(40), 200, "flatMap")
          assert.notEqual(
            Dataset.moduleEntries((yield* compile(dir)).manifest.channels)[0]
              .digest,
            entry.digest,
          )
        }).pipe(Effect.provide(layerLocal(dir)))
      }),
    30_000,
  )
})
