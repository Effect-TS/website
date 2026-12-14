import { assert, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Reflection from "../src/Reflection.ts"

const entries = [
  {
    version: "v4",
    packageName: "effect",
    packageSlug: "effect",
    sourcePath: "src/Effect.ts",
    modulePath: "Effect",
  },
  {
    version: "v4",
    packageName: "@effect/platform-node",
    packageSlug: "platform-node",
    sourcePath: "src/NodeSocket.ts",
    modulePath: "NodeSocket",
  },
] as const

it("resolves TypeDoc symbol IDs to versioned module pages", () => {
  const resolve = Reflection.createSymbolResolver(entries)

  assert.deepEqual(
    resolve({
      packageName: "effect",
      packagePath: "./src\\Effect.ts",
      qualifiedName: "Effect.runPromise",
    }),
    Reflection.SymbolResolution.cases.Resolved.make({
      href: "/docs/v4/api/effect/Effect",
    }),
  )
  assert.deepEqual(
    resolve({
      packageName: "@effect/platform-node",
      packagePath: "src//NodeSocket.ts",
      qualifiedName: "",
    }),
    Reflection.SymbolResolution.cases.Resolved.make({
      href: "/docs/v4/api/platform-node/NodeSocket",
    }),
  )
  assert.deepEqual(
    resolve({
      packageName: "typescript",
      packagePath: "lib/lib.es5.d.ts",
      qualifiedName: "Promise",
    }),
    Reflection.SymbolResolution.cases.External.make({}),
  )
  assert.deepEqual(
    resolve({
      packageName: "effect",
      packagePath: "../src/Effect.ts",
      qualifiedName: "Effect",
    }),
    Reflection.SymbolResolution.cases.InvalidPath.make({}),
  )
})

it("scopes normalized source paths and ambiguity to each package", () => {
  const [core, platform] = entries
  const resolve = Reflection.createSymbolResolver([
    core,
    { ...core, sourcePath: "./src//Effect.ts", modulePath: "Alias" },
    { ...platform, sourcePath: core.sourcePath },
  ])
  const target = {
    packageName: core.packageName,
    packagePath: core.sourcePath,
    qualifiedName: "Effect",
  }
  assert.deepEqual(
    resolve(target),
    Reflection.SymbolResolution.cases.Ambiguous.make({}),
  )
  assert.deepEqual(
    resolve({ ...target, packageName: platform.packageName }),
    Reflection.SymbolResolution.cases.Resolved.make({
      href: "/docs/v4/api/platform-node/NodeSocket",
    }),
  )
  assert.deepEqual(
    resolve({ ...target, packagePath: platform.sourcePath }),
    Reflection.SymbolResolution.cases.Missing.make({}),
  )
})

it("does not choose between duplicate symbol targets", () => {
  const resolve = Reflection.createSymbolResolver([...entries, entries[0]])
  assert.deepEqual(
    resolve({
      packageName: "effect",
      packagePath: "src/Effect.ts",
      qualifiedName: "Effect",
    }),
    Reflection.SymbolResolution.cases.Ambiguous.make({}),
  )
})

it.effect("bounds package reads while preserving manifest order", () =>
  Effect.gen(function* () {
    const identity = { channel: "v4", revision: "a".repeat(40) }
    const packages = Array.from({ length: 12 }, (_, i) => ({
      name: "pkg-" + i,
      version: "1.0.0",
      manifest: "pkg-" + i + "/manifest.json",
    }))
    let active = 0
    let peak = 0
    const files = FileSystem.layerNoop({
      readDirectoryEntries: () =>
        Effect.succeed([{ name: "v4", type: "Directory" }]),
      readFileString: Effect.fnUntraced(function* (file) {
        if (file === "/data/v4/manifest.json") {
          return JSON.stringify({
            ...identity,
            datasetSchemaVersion: 1,
            typedocVersion: "0.28.20",
            typedocSchemaVersion: "2.0",
            packages,
          })
        }
        const pkg = packages.find(
          (entry) => file === "/data/v4/" + entry.manifest,
        )
        assert.isDefined(pkg)
        peak = Math.max(peak, ++active)
        yield* Effect.yieldNow
        if (pkg === packages[0]) {
          yield* Effect.yieldNow
        }
        active--
        return JSON.stringify({
          ...identity,
          name: pkg.name,
          version: pkg.version,
          schemaVersion: 3,
          description: pkg.name,
          npmUrl: "https://npmjs.com",
          sourceUrl: "https://example.org",
          barrels: [],
          modules: [
            {
              export: ".",
              source: "src/index.ts",
              json: "index.json",
              sha256: "b".repeat(64),
            },
          ],
        })
      }),
    })
    const entries = yield* Reflection.Reflection.use((service) =>
      service.loadEntries("/data"),
    ).pipe(
      Effect.provide(
        Reflection.layer.pipe(Layer.provide(Layer.merge(files, Path.layer))),
      ),
    )
    assert.isAbove(peak, 1)
    assert.isAtMost(peak, 8)
    assert.deepEqual(
      entries.map((entry) => entry.data.packageName),
      packages.map((pkg) => pkg.name),
    )
  }),
)
