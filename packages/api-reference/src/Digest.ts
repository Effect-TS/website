import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Module from "node:module"
import * as Crypto from "node:crypto"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export const Digest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ContentHash"))
export type Digest = typeof Digest.Type
export const ModuleDigest = Digest.pipe(Schema.brand("ModuleDigest"))
export type ModuleDigest = typeof ModuleDigest.Type
export const DatasetId = Digest.pipe(Schema.brand("DatasetId"))
export type DatasetId = typeof DatasetId.Type
export function digest(bytes: string | Uint8Array) {
  return Digest.make(Crypto.createHash("sha256").update(bytes).digest("hex"))
}

export class IntegrityError extends Schema.TaggedError<
  IntegrityError,
  { readonly brand: unique symbol }
>()("IntegrityError", {
  key: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export const verify = Effect.fnUntraced(function* (
  key: string,
  bytes: string | Uint8Array,
  expected: string,
) {
  const actual = digest(bytes)
  if (actual !== expected) {
    return yield* new IntegrityError({ key, expected, actual })
  }
})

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
  const Lexer = yield* Effect.promise(() => import("es-module-lexer"))
  yield* Effect.promise(Lexer.init)
  // Set iteration includes newly discovered files and visits cycles once.
  for (const file of files) {
    const name = path.relative(base, file).split(path.sep).join("/")
    const bytes = yield* fs.readFile(file)
    hashes.set(name, digest(bytes))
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
  return digest(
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
