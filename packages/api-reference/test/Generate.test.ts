import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import * as Domain from "@website/domain/ApiReference"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Digest from "../src/Digest.ts"
import * as Generate from "../src/Generate.ts"
import * as Process from "../src/Process.ts"

const revision = "a".repeat(40)
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const { join } = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const repository = join(root, "checkout")
  const output = join(root, "v4")
  const pkg = join(repository, "packages", "nested", "demo")
  const write = Effect.fnUntraced(function* (file: string, text: string) {
    yield* fs.writeFileString(join(pkg, file), text)
  })
  yield* fs.makeDirectory(join(pkg, "src", "internal"), { recursive: true })
  yield* write(
    "package.json",
    JSON.stringify({
      name: "@effect/demo",
      version: "1.0.0",
      exports: {
        ".": "./src/index.ts",
        "./*": { types: "./src/*.ts" },
        "./index": null,
        "./Hidden": null,
      },
    }),
  )
  yield* write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { types: [], noLib: true },
      include: ["src/**/*.ts"],
    }),
  )
  yield* write("src/index.ts", 'export * from "./Example"')
  yield* write(
    "src/Example.ts",
    "/** Module summary. */\n\n/** Value summary. */\nexport const value = 42",
  )
  yield* write("src/Hidden.ts", "export const hidden = true")
  yield* write("src/internal/Private.ts", "export const internal = true")
  const generate = yield* Generate.make.pipe(
    Effect.provideService(Process.CommandRunner, {
      run: () => Effect.succeed(revision + "\n"),
      execute: () => Effect.die("Unexpected execute"),
      inherit: () => Effect.die("Unexpected inherit"),
    }),
  )
  const run = generate.run({
    version: "v4",
    repository,
    output,
    package: "@effect/demo",
  })
  return { fs, join, root, output, write, run }
})

layer(NodeServices.layer)("Generate", (it) => {
  it.effect(
    "writes valid package manifests, filters exports and preserves the last successful snapshot on failure",
    () =>
      Effect.gen(function* () {
        const { fs, join, root, output, write, run } = yield* fixture
        yield* run
        const datasetPath = join(output, "manifest.json")
        const original = yield* fs.readFileString(datasetPath)
        const dataset = yield* Schema.decodeEffect(
          Schema.fromJsonString(Domain.ApiReferenceDatasetManifest),
        )(original)
        assert.equal(dataset.revision, revision)
        assert.deepEqual(dataset.packages, [
          {
            name: "@effect/demo",
            version: "1.0.0",
            manifest: "@effect/demo/manifest.json",
          },
        ])
        const dir = join(output, "@effect/demo")
        const pkg = yield* Schema.decodeEffect(
          Schema.fromJsonString(Domain.ApiReferencePackageManifest),
        )(yield* fs.readFileString(join(dir, "manifest.json")))
        assert.deepEqual(
          pkg.modules.map((m) => m.export),
          ["./Example"],
        )
        assert.equal(pkg.modules[0]?.barrel, ".")
        const reflection = yield* fs.readFileString(join(dir, "Example.json"))
        assert.include(reflection, "Module summary.")
        assert.equal(pkg.modules[0]?.sha256, Digest.digest(reflection))
        assert.isDefined(pkg.modules[0]?.fingerprint)

        // Exercise replacement, including stale files created by a previous build.
        const stale = join(output, "removed.json")
        yield* fs.writeFileString(stale, "old")
        yield* run
        assert.isFalse(yield* fs.exists(stale))

        yield* write("src/manifest.ts", "export const conflict = 1")
        const error = yield* Effect.flip(run)
        assert.equal(error._tag, "GenerateError")
        assert.equal(yield* fs.readFileString(datasetPath), original)
        assert.sameMembers(yield* fs.readDirectory(root), ["checkout", "v4"])
      }),
    15000,
  )

  it.effect("refuses to replace an unmarked nonempty output directory", () =>
    Effect.gen(function* () {
      const { fs, join, output, run } = yield* fixture
      yield* fs.makeDirectory(output)
      const file = join(output, "untouched")
      yield* fs.writeFileString(file, "original")
      assert.equal((yield* Effect.flip(run))._tag, "GenerateError")
      assert.equal(yield* fs.readFileString(file), "original")
    }),
  )
})
