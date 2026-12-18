import { assert, layer } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Domain from "@website/domain/ApiReference"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import * as Zlib from "node:zlib"
import * as ArchiveData from "../src/ArchiveData.ts"
import {
  ArchivePublisher,
  layer as layerArchive,
} from "../src/ArchivePublish.ts"
import * as Artifacts from "../src/Artifacts.ts"
import * as Dataset from "../src/Dataset.ts"
import { digest } from "../src/Digest.ts"
import { GitHub } from "../src/GitHub.ts"
import { ObjectStore, StorageError } from "../src/ObjectStore.ts"
import { CommandRunner } from "../src/Process.ts"

const release = "4.2.0"
const revision = "a".repeat(40)
const pointerKey = ArchiveData.releasePointerKey("v4", release)
const asset = "api-assets/ec.abc12.css"

const document = (title: string) =>
  JSON.stringify({
    commentHtml: title,
    examples: [],
    declarationCount: 0,
    groups: [],
  })

/** Write a compiled store with two modules and return its dataset ID. */
const compiledStore = Effect.fnUntraced(function* (dir: string) {
  const store = yield* Artifacts.makeLocal(dir)
  const modules = []
  for (const path of ["Array", "Option"]) {
    const content = document(path)
    const hash = Dataset.ModuleEntry.fields.digest.make(digest(content))
    yield* store.write(Artifacts.objectKey(hash), content)
    modules.push({ path, digest: hash })
  }
  const manifest = JSON.stringify({
    format: 3,
    channels: {
      v4: {
        repository: Domain.EffectRepository,
        revision,
        release,
        packages: [
          {
            name: "effect",
            slug: "effect",
            version: release,
            description: "",
            npmUrl: "",
            source: { directory: "packages/effect" },
            modules,
          },
        ],
      },
    },
  })
  yield* Schema.decodeEffect(Schema.fromJsonString(Dataset.Manifest))(manifest)
  const id = digest(manifest)
  yield* store.write(`datasets/${id}.json`, manifest)
  return id
})

/** Mirror the web exporter: plain objects, index and pointer, plus one asset. */
const exportArchive = Effect.fnUntraced(function* (
  storeDir: string,
  datasetId: string,
  output: string,
  snippet: string,
) {
  const out = yield* Artifacts.makeLocal(output)
  return yield* Effect.gen(function* () {
    const dataset = yield* Dataset.Dataset
    const channels = yield* Dataset.releaseChannels(
      yield* dataset.load(datasetId),
      release,
    )
    const entries = Dataset.moduleEntries(channels)
    const objects: Record<string, string> = {}
    for (const entry of entries) {
      const json = yield* ArchiveData.encodeArchiveObject({
        document: yield* dataset.readDocument(
          entry,
          Domain.apiRoot("v4", release),
        ),
        snippets: { "module:0": snippet },
      })
      objects[entry.id] = digest(json)
      yield* out.write(ArchiveData.objectKey(digest(json)), json)
    }
    const index = yield* ArchiveData.encodeArchiveDataset({
      format: 1,
      channel: "v4",
      release,
      entries: entries as never,
      objects,
    })
    const id = digest(index)
    yield* out.write(ArchiveData.datasetKey(id), index)
    yield* out.write(
      pointerKey,
      yield* ArchiveData.encodeReleasePointer({ format: 1, dataset: id }),
    )
    yield* out.write(asset, ".ec{}")
    return { id, objects }
  }).pipe(
    Effect.provide(Dataset.layer),
    Effect.provide(Artifacts.layerLocal(storeDir)),
  )
})

/** In-memory R2 with ETags and a hook that runs before each conditional write. */
const memoryStore = () => {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>()
  let version = 0
  const hooks = {
    beforePut: (_key: string): Effect.Effect<void, StorageError> => Effect.void,
  }
  const set = (key: string, bytes: Uint8Array) =>
    objects.set(key, { bytes, etag: `"${++version}"` })
  const service = ObjectStore.of({
    getObject: (key) =>
      Effect.sync(() => Option.fromUndefinedOr(objects.get(key))),
    putObjectIfAbsent: (key, bytes) =>
      hooks.beforePut(key).pipe(
        Effect.map(() => {
          if (objects.has(key)) {
            return false
          }
          set(key, bytes)
          return true
        }),
      ),
    putObjectIfMatch: (key, bytes, etag) =>
      hooks.beforePut(key).pipe(
        Effect.map(() => {
          if (objects.get(key)?.etag !== etag) {
            return false
          }
          set(key, bytes)
          return true
        }),
      ),
  })
  return { objects, hooks, set, service }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const encode = (value: string) => new TextEncoder().encode(value)

const setup = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem
  const { join } = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const storeDir = join(root, "store")
  const datasetId = yield* compiledStore(storeDir)
  const link = `<link rel="stylesheet" href="/${asset}">`
  const first = yield* exportArchive(
    storeDir,
    datasetId,
    join(root, "a"),
    `${link}<pre>a</pre>`,
  )
  const second = yield* exportArchive(
    storeDir,
    datasetId,
    join(root, "b"),
    `${link}<pre>b</pre>`,
  )
  const r2 = memoryStore()
  let tagCommit = revision
  const runner = yield* CommandRunner.make
  const github = yield* GitHub.make.pipe(
    Effect.provideService(CommandRunner, {
      ...runner,
      run: () =>
        Effect.sync(() => `${tagCommit}\trefs/tags/effect@${release}\n`),
    }),
  )
  const publisher = yield* ArchivePublisher.pipe(Effect.provide(layerArchive))
  const publish = (data: string, replaceDataset?: string, ifAbsent?: boolean) =>
    publisher
      .publishArchive({
        data,
        release,
        store: storeDir,
        dataset: datasetId,
        replaceDataset,
        ifAbsent,
      })
      .pipe(
        Effect.provideService(ObjectStore, r2.service),
        Effect.provideService(GitHub, github),
      )
  /** Rewrite a module object in export `a` and re-chain its index and pointer. */
  const rewriteObject = Effect.fnUntraced(function* (
    edit: (json: string) => string,
  ) {
    const [moduleId, hash] = Object.entries(first.objects)[0]
    const a = join(root, "a")
    const objectPath = join(a, ArchiveData.objectKey(hash))
    const json = edit(yield* fs.readFileString(objectPath))
    yield* fs.remove(objectPath)
    yield* fs.writeFileString(
      join(a, ArchiveData.objectKey(digest(json))),
      json,
    )
    const indexPath = join(a, ArchiveData.datasetKey(first.id))
    const index = (yield* fs.readFileString(indexPath)).replace(
      hash,
      digest(json),
    )
    yield* fs.remove(indexPath)
    yield* fs.writeFileString(
      join(a, ArchiveData.datasetKey(digest(index))),
      index,
    )
    yield* fs.writeFileString(
      join(a, pointerKey),
      JSON.stringify({ format: 1, dataset: digest(index) }),
    )
    return moduleId
  })
  return {
    fs,
    join,
    root,
    rewriteObject,
    r2,
    first,
    second,
    a: join(root, "a"),
    b: join(root, "b"),
    publish,
    setTag: (commit: string) => {
      tagCommit = commit
    },
  }
})

layer(NodeServices.layer)("ArchivePublish", (it) => {
  it.effect("publishes gzip by-path objects and writes the pointer last", () =>
    Effect.gen(function* () {
      const t = yield* setup()
      const order: Array<string> = []
      t.r2.hooks.beforePut = (key) => Effect.sync(() => void order.push(key))
      const id = yield* t.publish(t.a)
      assert.equal(id, t.first.id)
      assert.equal(order.at(-1), pointerKey)
      assert.equal(order.at(-2), ArchiveData.datasetKey(id) + ".gz")

      const pointer = yield* ArchiveData.decodeReleasePointer(
        text(t.r2.objects.get(pointerKey)!.bytes),
      )
      assert.deepEqual(pointer, {
        format: 1,
        dataset: id,
        encoding: "gzip",
        layout: "by-path",
      })
      for (const [moduleId, hash] of Object.entries(t.first.objects)) {
        const stored = t.r2.objects.get(
          ArchiveData.modulePathKey(id, moduleId) + ".gz",
        )!
        assert.equal(digest(Zlib.gunzipSync(stored.bytes)), hash)
      }
      const index = t.r2.objects.get(ArchiveData.datasetKey(id) + ".gz")!
      assert.equal(digest(Zlib.gunzipSync(index.bytes)), id)
      assert.equal(text(t.r2.objects.get(asset)!.bytes), ".ec{}")

      // Replaying a published release writes nothing.
      order.length = 0
      assert.equal(yield* t.publish(t.a), id)
      assert.deepEqual(order, [])
    }).pipe(Effect.scoped),
  )

  it.effect("rejects untrusted exports before writing anything", () =>
    Effect.gen(function* () {
      const t = yield* setup()
      const reject = Effect.fnUntraced(function* (tag: string) {
        assert.equal((yield* Effect.flip(t.publish(t.a)))._tag, tag)
        assert.equal(t.r2.objects.size, 0)
      })

      t.setTag("b".repeat(40))
      yield* reject("InvalidReleaseTag")
      t.setTag(revision)

      // A forged object that no longer matches its digest.
      const [hash] = Object.values(t.first.objects)
      const objectPath = t.join(t.a, ArchiveData.objectKey(hash))
      const original = yield* t.fs.readFileString(objectPath)
      yield* t.fs.writeFileString(objectPath, original + " ")
      yield* reject("IntegrityError")
      yield* t.fs.writeFileString(objectPath, original)

      // A consistent export whose document differs from the compiled one.
      const moduleId = yield* t.rewriteObject((json) =>
        json.replace('"commentHtml":"Array"', '"commentHtml":"Forged"'),
      )
      const mismatch = yield* Effect.flip(t.publish(t.a))
      assert.equal(mismatch._tag, "InvalidArchive")
      assert.include(
        mismatch.message,
        `Module ${moduleId} does not match the compiled document`,
      )
      assert.equal(t.r2.objects.size, 0)
    }).pipe(Effect.scoped),
  )

  it.effect("accepts reordered keys but no unknown fields", () =>
    Effect.gen(function* () {
      const t = yield* setup()
      // Compare documents, not bytes: key order may differ.
      yield* t.rewriteObject((json) => {
        const { document, snippets } = JSON.parse(json)
        return JSON.stringify({ snippets, document })
      })
      assert.isString(yield* t.publish(t.a))

      const other = yield* setup()
      yield* other.rewriteObject((json) =>
        json.replace('"document":{', '"document":{"extra":"<script>",'),
      )
      assert.equal(
        (yield* Effect.flip(other.publish(other.a)))._tag,
        "SchemaError",
      )
      assert.equal(other.r2.objects.size, 0)
    }).pipe(Effect.scoped),
  )

  it.effect("refuses links, unrelated files and bad assets", () =>
    Effect.gen(function* () {
      const t = yield* setup()
      const refuse = Effect.fnUntraced(function* (message: string) {
        const error = yield* Effect.flip(t.publish(t.a))
        assert.equal(error._tag, "InvalidArchive")
        assert.include(error.message, message)
        assert.equal(t.r2.objects.size, 0)
      })
      const write = (key: string, text: string) =>
        t.fs.writeFileString(t.join(t.a, key), text)

      yield* write("api-assets/unrelated.css", ".x{}")
      yield* refuse("Unexpected file")
      yield* t.fs.remove(t.join(t.a, "api-assets/unrelated.css"))
      yield* write(asset, "")
      yield* refuse("Empty asset")
      yield* t.fs.remove(t.join(t.a, asset))
      yield* refuse("Missing from the export")
      yield* write(asset, ".ec{}")

      // Symbolic links are refused for the root, directories and files.
      const link = t.join(t.root, "link")
      yield* t.fs.symlink(t.a, link)
      const error = yield* Effect.flip(t.publish(link))
      assert.include(error.message, "Unexpected SymbolicLink")
      const slashed = yield* Effect.flip(t.publish(`${link}/`))
      assert.include(slashed.message, "Unexpected SymbolicLink")
      yield* t.fs.rename(t.join(t.a, "api-assets"), t.join(t.root, "assets"))
      yield* t.fs.symlink(t.join(t.root, "assets"), t.join(t.a, "api-assets"))
      yield* refuse("Unexpected SymbolicLink")
      yield* t.fs.remove(t.join(t.a, "api-assets"))
      yield* t.fs.makeDirectory(t.join(t.a, "api-assets"))
      yield* t.fs.symlink(
        t.join(t.root, "assets/ec.abc12.css"),
        t.join(t.a, asset),
      )
      yield* refuse("Unexpected SymbolicLink")

      // Module scripts are not a published asset type.
      const other = yield* setup()
      yield* other.rewriteObject((json) =>
        json.replaceAll(asset, "api-assets/ec.abc12.mjs"),
      )
      const mjs = yield* Effect.flip(other.publish(other.a))
      assert.include(mjs.message, "Unpublishable asset api-assets/ec.abc12.mjs")

      // Text must be strict UTF-8.
      yield* other.fs.writeFile(
        other.join(other.a, pointerKey),
        new Uint8Array([0xff]),
      )
      const utf8 = yield* Effect.flip(other.publish(other.a))
      assert.equal(utf8._tag, "InvalidArchive")
      assert.include(utf8.message, "Not valid UTF-8")
    }).pipe(Effect.scoped),
  )

  it.effect("requires the exact previous dataset to replace a release", () =>
    Effect.gen(function* () {
      const t = yield* setup()
      const conflict = yield* Effect.flip(t.publish(t.a, t.second.id))
      assert.equal(conflict._tag, "PointerConflict")
      assert.equal(t.r2.objects.size, 0)

      yield* t.publish(t.a)
      assert.equal((yield* Effect.flip(t.publish(t.b)))._tag, "ArchiveExists")
      assert.equal(
        (yield* Effect.flip(t.publish(t.b, t.second.id)))._tag,
        "PointerConflict",
      )
      assert.equal(yield* t.publish(t.b, t.first.id), t.second.id)
      const pointer = text(t.r2.objects.get(pointerKey)!.bytes)
      assert.include(pointer, t.second.id)
      // Replaying the repair keeps the repaired pointer.
      assert.equal(yield* t.publish(t.b, t.first.id), t.second.id)
    }).pipe(Effect.scoped),
  )

  it.effect("keeps any valid existing pointer with ifAbsent", () =>
    Effect.gen(function* () {
      const t = yield* setup()
      const options = yield* Effect.flip(t.publish(t.a, t.first.id, true))
      assert.equal(options._tag, "InvalidOptions")
      assert.equal(t.r2.objects.size, 0)

      // Publishes when the release has no pointer.
      assert.equal(yield* t.publish(t.a, undefined, true), t.first.id)
      const published = t.r2.objects.get(pointerKey)!

      // A different dataset leaves the pointer and uploads nothing.
      const writes: Array<string> = []
      t.r2.hooks.beforePut = (key) => Effect.sync(() => void writes.push(key))
      assert.equal(yield* t.publish(t.b, undefined, true), t.first.id)
      assert.deepEqual(writes, [])
      assert.strictEqual(t.r2.objects.get(pointerKey), published)

      // A malformed pointer still fails.
      t.r2.set(pointerKey, encode("{"))
      assert.equal(
        (yield* Effect.flip(t.publish(t.b, undefined, true)))._tag,
        "SchemaError",
      )

      // Losing the pointer race to any valid pointer is a no-op.
      const raced = yield* setup()
      raced.r2.hooks.beforePut = (key) =>
        key === pointerKey && !raced.r2.objects.has(pointerKey)
          ? Effect.sync(() =>
              raced.r2.set(
                key,
                encode(JSON.stringify({ format: 1, dataset: raced.second.id })),
              ),
            )
          : Effect.void
      assert.equal(
        yield* raced.publish(raced.a, undefined, true),
        raced.second.id,
      )
      assert.include(
        text(raced.r2.objects.get(pointerKey)!.bytes),
        raced.second.id,
      )

      // A malformed pointer written during the race fails too.
      const broken = yield* setup()
      broken.r2.hooks.beforePut = (key) =>
        key === pointerKey && !broken.r2.objects.has(pointerKey)
          ? Effect.sync(() => broken.r2.set(key, encode("{")))
          : Effect.void
      assert.equal(
        (yield* Effect.flip(broken.publish(broken.a, undefined, true)))._tag,
        "SchemaError",
      )
    }).pipe(Effect.scoped),
  )

  it.effect(
    "accepts other gzip encodings and refuses corrupt existing objects",
    () =>
      Effect.gen(function* () {
        const t = yield* setup()
        const [moduleId, hash] = Object.entries(t.first.objects)[0]
        const key = ArchiveData.modulePathKey(t.first.id, moduleId) + ".gz"
        const plain = yield* t.fs.readFile(
          t.join(t.a, ArchiveData.objectKey(hash)),
        )
        t.r2.set(key, new Uint8Array(Zlib.gzipSync(plain, { level: 9 })))
        t.r2.set(asset, encode(".ec{}"))
        assert.equal(yield* t.publish(t.a), t.first.id)

        const other = yield* setup()
        other.r2.set(key, new Uint8Array(Zlib.gzipSync(encode("{}"))))
        assert.equal(
          (yield* Effect.flip(other.publish(other.a)))._tag,
          "IntegrityError",
        )
        other.r2.set(key, encode("not gzip"))
        const corrupt = yield* Effect.flip(other.publish(other.a))
        assert.equal(corrupt._tag, "IntegrityError")
        assert.include(
          corrupt._tag === "IntegrityError" ? corrupt.actual : "",
          "invalid gzip",
        )
        other.r2.objects.delete(key)
        other.r2.set(asset, encode(".changed{}"))
        assert.equal(
          (yield* Effect.flip(other.publish(other.a)))._tag,
          "IntegrityError",
        )
        assert.isFalse(other.r2.objects.has(pointerKey))
      }).pipe(Effect.scoped),
  )

  it.effect("resumes after a failed upload and handles pointer races", () =>
    Effect.gen(function* () {
      const t = yield* setup()
      t.r2.hooks.beforePut = (key) =>
        key.includes("/Option.json")
          ? Effect.fail(new StorageError({ key, operation: "PUT" }))
          : Effect.void
      assert.equal((yield* Effect.flip(t.publish(t.a)))._tag, "StorageError")
      assert.isFalse(t.r2.objects.has(pointerKey))

      // Another publisher claims the release while this one uploads.
      t.r2.hooks.beforePut = (key) =>
        key === pointerKey && !t.r2.objects.has(pointerKey)
          ? Effect.sync(() =>
              t.r2.set(
                key,
                encode(JSON.stringify({ format: 1, dataset: t.second.id })),
              ),
            )
          : Effect.void
      assert.equal((yield* Effect.flip(t.publish(t.a)))._tag, "PointerConflict")
      assert.include(text(t.r2.objects.get(pointerKey)!.bytes), t.second.id)

      // Concurrent publishers of the same dataset both succeed.
      const fresh = yield* setup()
      const ids = yield* Effect.all(
        [fresh.publish(fresh.a), fresh.publish(fresh.a)],
        {
          concurrency: "unbounded",
        },
      )
      assert.deepEqual(ids, [fresh.first.id, fresh.first.id])

      // A pointer replaced mid-repair is not overwritten.
      fresh.r2.hooks.beforePut = (key) =>
        key === pointerKey
          ? Effect.sync(() =>
              fresh.r2.set(key, fresh.r2.objects.get(key)!.bytes),
            )
          : Effect.void
      assert.equal(
        (yield* Effect.flip(fresh.publish(fresh.b, fresh.first.id)))._tag,
        "PointerConflict",
      )
      assert.include(
        text(fresh.r2.objects.get(pointerKey)!.bytes),
        fresh.first.id,
      )
    }).pipe(Effect.scoped),
  )
})
