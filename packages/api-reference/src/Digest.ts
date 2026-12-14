import * as Crypto from "node:crypto"
import * as Module from "node:module"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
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

const DependencyMap = Schema.Record(Schema.String, Schema.String)
const PackageManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    dependencies: Schema.optionalKey(DependencyMap),
    optionalDependencies: Schema.optionalKey(DependencyMap),
    peerDependencies: Schema.optionalKey(DependencyMap),
    peerDependenciesMeta: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Struct({ optional: Schema.optionalKey(Schema.Boolean) }),
      ),
    ),
  }),
)
const decodeManifest = Schema.decodeEffect(PackageManifest)

const packageName = (specifier: string) =>
  specifier.startsWith("@")
    ? specifier.split("/", 2).join("/")
    : (specifier.split("/", 1)[0] ?? specifier)

const packageIdentity = (name: string, version: string, realPath: string) => {
  const patch = /patch_hash=([^_/\\]+)/.exec(realPath)?.[1]
  return `package:${name}@${version}${patch ? `+patch=${patch}` : ""}`
}

function findPackage(name: string, from: string, optional: boolean) {
  try {
    const found = Module.findPackageJSON(name, from)
    if (found !== undefined || optional) {
      return found
    }
    throw new Error(`Cannot find package '${name}' imported from ${from}`)
  } catch (error) {
    if (
      optional &&
      Predicate.hasProperty(error, "code") &&
      error.code === "ERR_MODULE_NOT_FOUND"
    ) {
      return undefined
    }
    throw error
  }
}

/**
 * Follow local imports, including type-only edges and workspace package exports,
 * and pin external runtime dependencies via their resolved package manifests
 * and transitive dependency graphs.
 */
export const sourceDigest = Effect.fn("sourceDigest")(function* (
  entries: ReadonlyArray<string>,
  root = new URL("../../../", import.meta.url),
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* fs.realPath(yield* path.fromFileUrl(root))
  const files = new Set(entries.map((entry) => path.resolve(base, entry)))
  const hashes = new Map<string, string>()
  const queue: Array<[from: string, name: string, optional: boolean]> = []
  const decoder = new TextDecoder()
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
    yield* Effect.try(() => {
      const resolve = Module.createRequire(file).resolve
      const [imports] = Lexer.parse(decoder.decode(bytes), name)
      for (const { type, specifier } of imports) {
        if (type === "import-meta") {
          continue
        }
        if (!specifier) {
          throw new Error(`Cannot determine dynamic import in ${name}`)
        }
        if (Module.isBuiltin(specifier)) {
          continue
        }
        if (specifier.startsWith(".") || specifier.startsWith("@website/")) {
          files.add(resolve(specifier))
        } else {
          queue.push([file, packageName(specifier), false])
        }
      }
    })
  }

  const resolved = new Map<string, boolean>()
  const visited = new Set<string>()
  for (const [from, name, optional] of queue) {
    const key = `${path.dirname(from)}\0${name}`
    const cached = resolved.get(key)
    if (cached === true || (cached === false && optional)) {
      continue
    }
    const found = yield* Effect.try(() => findPackage(name, from, optional))
    if (found === undefined) {
      resolved.set(key, false)
      continue
    }
    resolved.set(key, true)
    const manifestPath = yield* fs.realPath(found)
    if (visited.has(manifestPath)) {
      continue
    }
    visited.add(manifestPath)
    const bytes = yield* fs.readFile(manifestPath)
    const manifest = yield* decodeManifest(decoder.decode(bytes))
    hashes.set(
      packageIdentity(manifest.name, manifest.version, manifestPath),
      digest(bytes),
    )
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      queue.push([manifestPath, dep, false])
    }
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) {
      queue.push([manifestPath, dep, true])
    }
    for (const dep of Object.keys(manifest.peerDependencies ?? {})) {
      const peerOptional = manifest.peerDependenciesMeta?.[dep]?.optional
      queue.push([manifestPath, dep, peerOptional === true])
    }
  }

  return digest(
    JSON.stringify(
      [...hashes.keys()].sort().map((name) => [name, hashes.get(name)]),
    ),
  )
})

export const generator = sourceDigest([
  "packages/api-reference/src/Generate.ts",
])
export const compiler = sourceDigest(["packages/api-reference/src/Compiler.ts"])
