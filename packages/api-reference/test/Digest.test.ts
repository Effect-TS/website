import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Digest from "../src/Digest.ts"

layer(NodeServices.layer)("Digest", (it) => {
  it.effect(
    "tracks local graph and transitive external packages while ignoring lockfile and unrelated packages",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const root = yield* path.toFileUrl(dir)
        const write = Effect.fnUntraced(function* (file: string, text: string) {
          const target = path.join(dir, file)
          yield* fs.makeDirectory(path.dirname(target), { recursive: true })
          yield* fs.writeFileString(target, text)
        })
        const writePkg = (name: string, manifest: Record<string, unknown>) =>
          write(`node_modules/${name}/package.json`, JSON.stringify(manifest))
        const tool = (version: string) => ({
          name: "@scope/tool",
          version,
          dependencies: { transitive: "1.0.0" },
          optionalDependencies: { "absent-optional": "1.0.0" },
          peerDependencies: { "peer-tool": "1.0.0", "opt-peer": "1.0.0" },
          peerDependenciesMeta: { "opt-peer": { optional: true } },
        })

        yield* write("pnpm-lock.yaml", "one")
        yield* write("package.json", '{"name":"fixture"}')
        yield* write("entry.ts", 'export * from "./child.ts"')
        yield* write(
          "child.ts",
          'import type { T } from "./types.ts"\nimport "node:crypto"\nimport "@scope/tool/a"\nimport "@scope/tool/b"\nexport type Value = T',
        )
        yield* write("types.ts", 'import "./entry.ts"; export type T = number')
        yield* writePkg("@scope/tool", tool("1.0.0"))
        yield* writePkg("transitive", { name: "transitive", version: "1.0.0" })
        yield* writePkg("peer-tool", { name: "peer-tool", version: "1.0.0" })
        yield* writePkg("unrelated", { name: "unrelated", version: "1.0.0" })

        const read = Digest.sourceDigest(["entry.ts"], root)
        const first = yield* read

        // Unrelated files, lockfile, root manifest and unused packages do not perturb the digest.
        yield* write("other.ts", "export const unrelated = 1")
        yield* write("pnpm-lock.yaml", "two")
        yield* write("package.json", '{"name":"fixture-v2"}')
        yield* writePkg("unrelated", { name: "unrelated", version: "2.0.0" })
        assert.equal(yield* read, first)

        // Local type-only, direct, transitive and required peer changes invalidate.
        yield* write("types.ts", "export type T = string")
        const afterLocal = yield* read
        assert.notEqual(afterLocal, first)
        yield* writePkg("@scope/tool", tool("1.0.1"))
        const afterDirect = yield* read
        assert.notEqual(afterDirect, afterLocal)
        yield* writePkg("transitive", { name: "transitive", version: "1.1.0" })
        const afterTransitive = yield* read
        assert.notEqual(afterTransitive, afterDirect)
        yield* writePkg("peer-tool", { name: "peer-tool", version: "2.0.0" })
        assert.notEqual(yield* read, afterTransitive)

        // Missing required external dependency and missing local import both fail.
        yield* fs.remove(path.join(dir, "node_modules/transitive"), {
          recursive: true,
        })
        assert.isTrue(yield* Effect.isFailure(read))
        yield* write("child.ts", 'import "./missing.ts"')
        assert.isTrue(yield* Effect.isFailure(read))
      }),
  )

  it.effect(
    "ignores pnpm peer suffix churn while invalidating on pnpm patch hashes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const run = Effect.fnUntraced(function* (storeDir: string) {
          const dir = yield* fs.makeTempDirectoryScoped()
          const pkg = path.join(
            dir,
            `node_modules/.pnpm/${storeDir}/node_modules/lib`,
          )
          yield* fs.makeDirectory(pkg, { recursive: true })
          yield* fs.writeFileString(path.join(dir, "entry.ts"), 'import "lib"')
          yield* fs.writeFileString(
            path.join(pkg, "package.json"),
            '{"name":"lib","version":"1.0.0"}',
          )
          yield* fs.symlink(pkg, path.join(dir, "node_modules/lib"))
          return yield* Digest.sourceDigest(
            ["entry.ts"],
            yield* path.toFileUrl(dir),
          )
        })

        const plain = yield* run("lib@1.0.0")
        assert.equal(yield* run("lib@1.0.0_supports-color@7.2.0"), plain)
        assert.notEqual(yield* run("lib@1.0.0_patch_hash=abcdef123456"), plain)
      }),
  )

  it.effect(
    "isolates compiler and generator read sets and deduplicates package resolutions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const inspect = (stage: typeof Digest.compiler) =>
          Effect.gen(function* () {
            const files = new Set<string>()
            const realPaths: Array<string> = []
            const tracking = FileSystem.makeNoop({
              realPath(file) {
                realPaths.push(file.split(path.sep).join("/"))
                return fs.realPath(file)
              },
              readFile(file) {
                files.add(file.split(path.sep).join("/"))
                return fs.readFile(file)
              },
            })
            yield* stage.pipe(
              Effect.provideService(FileSystem.FileSystem, tracking),
            )
            return {
              reads: (s: string) => [...files].some((f) => f.endsWith("/" + s)),
              realPaths: (s: string) =>
                realPaths.filter((f) => f.endsWith("/" + s)).length,
            }
          })

        const compiler = yield* inspect(Digest.compiler)
        const generator = yield* inspect(Digest.generator)

        for (const stage of [compiler, generator]) {
          assert.equal(
            stage.realPaths("api-reference/node_modules/effect/package.json"),
            1,
          )
          for (const shared of [
            "TypeDoc.ts",
            "domain/src/ApiReference.ts",
            "domain/src/ApiReferenceSnapshot.ts",
            "typedoc/package.json",
            "effect/package.json",
          ])
            assert.isTrue(stage.reads(shared), shared)
          for (const excluded of [
            "Snapshot.ts",
            "GitHub.ts",
            "ObjectStore.ts",
            "Publish.ts",
            "pnpm-lock.yaml",
            "api-reference/package.json",
            "domain/package.json",
            "aws4fetch/package.json",
          ])
            assert.isFalse(stage.reads(excluded), excluded)
        }
        for (const genOnly of [
          "Generate.ts",
          "Digest.ts",
          "typescript/package.json",
          "markdown-it/package.json",
          "ajv/package.json",
        ])
          assert.isTrue(generator.reads(genOnly), genOnly)
        assert.isFalse(compiler.reads("Generate.ts"))
        assert.isFalse(generator.reads("Artifacts.ts"))
        for (const compilerOnly of [
          "Compiler.ts",
          "Signature.ts",
          "Documentation.ts",
          "unified/package.json",
          "remark-parse/package.json",
          "micromark/package.json",
        ]) {
          assert.isTrue(compiler.reads(compilerOnly), compilerOnly)
          assert.isFalse(generator.reads(compilerOnly), compilerOnly)
        }
      }),
  )
})
