import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Lexer from "es-module-lexer"
import * as Module from "node:module"
import * as Digest from "./Digest.ts"

/** Follow local imports, including type-only edges and workspace package exports.
 * External dependencies are pinned by the workspace lockfile.
 */
export const sourceDigest = Effect.fn("sourceDigest")(function* (
  entries: ReadonlyArray<string>,
  root = new URL("../../../", import.meta.url),
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* path.fromFileUrl(root)
  const files = new Set(entries.map((entry) => path.resolve(base, entry)))
  files.add(path.join(base, "pnpm-lock.yaml"))
  const hashes = new Map<string, string>()
  yield* Effect.promise(Lexer.init)
  // Set iteration includes newly discovered files and visits cycles once.
  for (const file of files) {
    const name = path.relative(base, file).split(path.sep).join("/")
    const bytes = yield* fs.readFile(file)
    hashes.set(name, Digest.digest(bytes))
    if (!file.endsWith(".ts")) {
      continue
    }
    const [scope, pkg] = name.split("/")
    if (scope === "packages" && pkg) {
      files.add(path.join(base, scope, pkg, "package.json"))
    }
    yield* Effect.try(() => {
      const resolve = Module.createRequire(file).resolve
      const [imports] = Lexer.parse(new TextDecoder().decode(bytes), name)
      for (const { type, specifier } of imports) {
        if (type === "import-meta") {
          continue
        }
        if (!specifier) {
          throw new Error(`Cannot determine dynamic import in ${name}`)
        }
        if (specifier.startsWith(".") || specifier.startsWith("@website/")) {
          files.add(resolve(specifier))
        }
      }
    })
  }
  return Digest.digest(
    JSON.stringify(
      [...hashes.keys()].sort().map((name) => [name, hashes.get(name)]),
    ),
  )
})

export const generator = sourceDigest([
  "packages/api-reference/src/Generate.ts",
  "packages/api-reference/src/Snapshot.ts",
])
export const compiler = sourceDigest(["packages/api-reference/src/Compiler.ts"])
