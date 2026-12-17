import * as NodeServices from "@effect/platform-node/NodeServices"
import type * as Dataset from "@website/api-reference/Dataset"
import * as Effect from "effect/Effect"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, assert, describe, test } from "vite-plus/test"
import {
  ARCHIVE_FORMAT,
  datasetKey,
  encodeArchiveDataset,
  encodeArchiveObject,
  encodeReleasePointer,
  MAX_HIGHLIGHTED_SIGNATURE_LENGTH,
  objectKey,
  releasePointerKey,
} from "@website/api-reference/ArchiveData"
import { verifyApiArchive } from "../../../scripts/verify-api-archive.ts"
import { makeDocument, makeEntry, sha256 } from "./archive-test-helpers.ts"

const ASSET = "/api-assets/ec.test.css"
const snippet = `<link rel="stylesheet" href="${ASSET}"><pre>code</pre>`

interface Module {
  readonly entry: Dataset.ModuleEntry
  readonly document: Dataset.ModuleDocument
  readonly snippets: Record<string, string>
}

const arrayModule = (): Module => ({
  entry: makeEntry({ modulePath: "Array" }),
  document: makeDocument({
    commentHtml:
      '<p>See <a href="/docs/v4/api/effect/Option#some">Option</a> and <a href="/docs/v3/api/effect/Effect">v3</a>.</p>',
  }),
  snippets: { "module:0": snippet, "signature:make": snippet },
})

const optionModule = (): Module => ({
  entry: makeEntry({ modulePath: "Option" }),
  document: makeDocument({
    commentHtml:
      '<p>Back to <a href="/docs/v4/api/releases/4.2.0/effect/Array#constructors">Array</a>.</p>',
    examples: [],
    groups: [
      {
        name: "Constructors",
        slug: "constructors",
        declarations: [
          {
            anchor: "some",
            category: "constructors",
            kind: "function",
            name: "some",
            signature: `declare const some: "${"x".repeat(MAX_HIGHLIGHTED_SIGNATURE_LENGTH)}"`,
            examples: [
              { language: "typescript", ownerName: "some", source: "some(1)" },
            ],
          },
        ],
      },
    ],
  }),
  snippets: { "example:some:0": snippet },
})

const dirs: Array<string> = []
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

async function writeArchive(
  modules: ReadonlyArray<Module>,
  options: { readonly asset?: boolean; readonly corrupt?: boolean } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), "verify-api-archive-"))
  dirs.push(dir)
  const put = async (key: string, text: string) => {
    await mkdir(path.dirname(path.join(dir, key)), { recursive: true })
    await writeFile(path.join(dir, key), text)
  }
  const objects: Record<string, string> = {}
  for (const { entry, document, snippets } of modules) {
    const json = await Effect.runPromise(
      encodeArchiveObject({ document, snippets }),
    )
    const digest = sha256(json)
    objects[entry.id] = digest
    await put(objectKey(digest), options.corrupt ? json + " " : json)
  }
  const [first, ...rest] = modules.map((m) => m.entry)
  if (first === undefined) throw new Error("No modules")
  const datasetJson = await Effect.runPromise(
    encodeArchiveDataset({
      format: ARCHIVE_FORMAT,
      channel: "v4",
      release: "4.2.0",
      entries: [first, ...rest],
      objects,
    }),
  )
  const dataset = sha256(datasetJson)
  await put(datasetKey(dataset), datasetJson)
  await put(
    releasePointerKey("v4", "4.2.0"),
    await Effect.runPromise(
      encodeReleasePointer({ format: ARCHIVE_FORMAT, dataset }),
    ),
  )
  if (options.asset ?? true) await put(ASSET.slice(1), "body{}")
  return dir
}

const verify = (outputDir: string, release = "4.2.0") =>
  Effect.runPromise(
    verifyApiArchive({ outputDir, release }).pipe(
      Effect.provide(NodeServices.layer),
    ),
  )

async function failure(outputDir: string, release = "4.2.0") {
  try {
    await verify(outputDir, release)
  } catch (error) {
    return String(error)
  }
  assert.fail("Expected verification to fail")
}

describe("verify-api-archive", () => {
  test("accepts a complete plain export", async () => {
    const summary = await verify(
      await writeArchive([arrayModule(), optionModule()]),
    )
    assert.strictEqual(summary.modules, 2)
    assert.strictEqual(summary.snippets, 3)
    assert.strictEqual(summary.oversizedSignatures, 1)
    // v3 links sit outside the archive, and makeDocument's Array link
    // resolves to the release root.
    assert.strictEqual(summary.links, 3)
    assert.deepStrictEqual(summary.assets, [ASSET])
  })

  test("rejects a release with no pointer", async () => {
    const dir = await writeArchive([arrayModule(), optionModule()])
    assert.include(
      await failure(dir, "4.3.0"),
      "Missing archive/v1/v4/4.3.0.json",
    )
  })

  test("rejects objects whose bytes do not match their digest", async () => {
    const dir = await writeArchive([arrayModule(), optionModule()], {
      corrupt: true,
    })
    assert.include(await failure(dir), "SHA-256")
  })

  test("reports broken routes, fragments, references, snippets and assets", async () => {
    const array = arrayModule()
    const option = optionModule()
    const dir = await writeArchive(
      [
        {
          ...array,
          document: {
            ...array.document,
            commentHtml:
              '<p><a href="/docs/v4/api/effect/Missing">x</a> <a href="/docs/v4/api/effect/Option#nope">y</a> module:effect/Gone <a href="/docs/v4/api/effect/Query?x=1">q</a> <a href="/docs/v4/api/releases/4.1.0/effect/Array">old</a> <a href="/docs/v4/api/effect/%E0%A4%A">bad</a> <a href="/docs/v4/api/releases/4.2.0/effect%2FOption">slash</a> <a href="/docs/v4/api/releases/4.2.0/effect/Option%2F">trail</a> <a href="/docs/v4/api/releases/4.2.0/effect/Option#%E0%A4">frag</a></p>',
          },
          snippets: {
            "module:0":
              '<link rel="stylesheet" href="/api-assets/../x.css"><script src="/api-assets/"></script>',
            extra: snippet,
          },
        },
        {
          ...option,
          snippets: {
            "example:some:0": "<pre>code</pre>",
            "signature:some": "<pre>code</pre>",
          },
        },
      ],
      { asset: false },
    )
    const message = await failure(dir)
    for (const expected of [
      "links to missing page /docs/v4/api/releases/4.2.0/effect/Missing",
      "links to missing fragment /docs/v4/api/releases/4.2.0/effect/Option#nope",
      "links to missing page /docs/v4/api/releases/4.2.0/effect/Query?x=1",
      "links to another release /docs/v4/api/releases/4.1.0/effect/Array",
      "malformed link /docs/v4/api/releases/4.2.0/effect/%E0%A4%A",
      "malformed link /docs/v4/api/releases/4.2.0/effect%2FOption",
      "malformed link /docs/v4/api/releases/4.2.0/effect/Option%2F",
      "malformed link /docs/v4/api/releases/4.2.0/effect/Option#%E0%A4",
      "unpublishable asset /api-assets/../x.css",
      "v4/effect/Option has snippets but no stylesheet",
      "unresolved references: module:effect/Gone",
      "missing precompiled snippet signature:make",
      "unexpected snippet extra",
      "snippet for oversized signature signature:some",
      `${ASSET}: Missing ${ASSET.slice(1)}`,
    ]) {
      assert.include(message, expected)
    }
    assert.match(message, /unpublishable asset \/api-assets\/$/m)
    // Encoded separators must not decode into an existing page.
    assert.notInclude(
      message,
      "missing page /docs/v4/api/releases/4.2.0/effect%2F",
    )
    assert.notInclude(
      message,
      "missing page /docs/v4/api/releases/4.2.0/effect/Option%2F",
    )
    assert.notInclude(message, "unexpected snippet signature:some")
  })

  test("hashes object bytes before decoding them", async () => {
    const dir = await writeArchive([arrayModule(), optionModule()])
    const objects = path.dirname(path.join(dir, objectKey("x")))
    const [name] = await readdir(objects)
    if (name === undefined) throw new Error("No objects")
    await writeFile(path.join(objects, name), new Uint8Array([0xff]))
    const message = await failure(dir)
    assert.include(message, "SHA-256")
    assert.notInclude(message, "not valid UTF-8")
  })

  test("counts a shared object once", async () => {
    const option = optionModule()
    const summary = await verify(
      await writeArchive([
        { ...option, entry: makeEntry({ modulePath: "Array" }) },
        option,
      ]),
    )
    assert.strictEqual(summary.objects, 1)
    assert.strictEqual(summary.snippets, 1)
    assert.strictEqual(summary.oversizedSignatures, 1)
  })

  test("rejects empty or non-file assets", async () => {
    const dir = await writeArchive([arrayModule(), optionModule()])
    await writeFile(path.join(dir, ASSET.slice(1)), "")
    assert.include(await failure(dir), "not a nonempty file")
    await rm(path.join(dir, ASSET.slice(1)))
    await mkdir(path.join(dir, ASSET.slice(1)))
    assert.include(await failure(dir), "not a nonempty file")
  })

  test("reports invalid UTF-8 and read errors without crashing", async () => {
    const dir = await writeArchive([arrayModule(), optionModule()])
    const pointer = path.join(dir, releasePointerKey("v4", "4.2.0"))
    await writeFile(pointer, new Uint8Array([0xff, 0xfe]))
    assert.include(await failure(dir), "is not valid UTF-8")
    await rm(pointer)
    await mkdir(pointer)
    assert.include(await failure(dir), "Cannot read archive/v1/v4/4.2.0.json")
  })

  test("checks package module counts against the dataset", async () => {
    const dir = await writeArchive([arrayModule()])
    assert.include(await failure(dir), "packageModuleCount 2 != 1")
  })
})
