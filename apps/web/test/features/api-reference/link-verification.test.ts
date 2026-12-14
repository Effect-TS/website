import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { afterEach, assert, test, vi } from "vite-plus/test"
import { verifyApiReferenceLinks } from "../../../scripts/verify-api-reference-links.mjs"
import { apiReferenceLinkVerification } from "../../../src/features/api-reference/link-verification.ts"

const script = fileURLToPath(
  new URL("../../../scripts/verify-api-reference-links.mjs", import.meta.url),
)

const roots: Array<string> = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

// A static output holding the given pages, optionally inside `parent`.
const site = async (pages: Record<string, string>, parent = tmpdir()) => {
  const root = await mkdtemp(join(parent, "api-links-"))
  roots.push(root)
  for (const [route, html] of Object.entries(pages)) {
    const file = join(root, route, "index.html")
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, html)
  }
  return root
}

const valid = {
  "docs/v4/api/effect": `<a href="/docs/v4/api/effect/Array#map">map</a>`,
  "docs/v4/api/effect/Array": `<h2 id="map">map</h2><code>module:effect/Array</code>`,
  "docs/v4/getting-started": `<a href="/docs/v4/api/missing">ignored</a>`,
}

const quietly = () => vi.spyOn(console, "log").mockImplementation(() => {})

test("passes when every API link reaches a page and fragment", async () => {
  quietly()
  assert.strictEqual(await verifyApiReferenceLinks(await site(valid)), 2)
})

test("ignores docs pages when only a parent directory is named api", async () => {
  const parent = await mkdtemp(join(tmpdir(), "api-links-parent-"))
  roots.push(parent)
  await mkdir(join(parent, "api"))
  const root = await site(
    {
      "docs/v4/getting-started": `<a href="/docs/v4/api/missing">ignored</a>`,
      "docs/v4/releases/v4.0.0": `<a href="/docs/v4/api/gone">ignored</a>`,
    },
    join(parent, "api"),
  )
  quietly()
  assert.strictEqual(await verifyApiReferenceLinks(root), 0)
})

test("reports missing pages, missing fragments and unresolved references", async () => {
  const root = await site({
    ...valid,
    "docs/v4/api/effect": [
      `<a href="/docs/v4/api/effect/Missing">gone</a>`,
      `<a href="/docs/v4/api/effect/Array#flatMap">gone</a>`,
      `<p>See module:effect/Option.some</p>`,
    ].join(""),
  })
  const error = await verifyApiReferenceLinks(root).then(
    () => assert.fail("expected the verification to fail"),
    (error: unknown) => error,
  )
  assert.instanceOf(error, Error)
  assert.include(error.message, "failed (3)")
  assert.include(
    error.message,
    "links to missing page /docs/v4/api/effect/Missing",
  )
  assert.include(
    error.message,
    "links to missing fragment /docs/v4/api/effect/Array#flatMap",
  )
  assert.include(
    error.message,
    "unresolved references: module:effect/Option.some",
  )
})

test("the build hook verifies the directory Astro wrote", async () => {
  const hook = apiReferenceLinkVerification().hooks["astro:build:done"]
  assert.isDefined(hook)
  const done = (dir: string) =>
    hook({ dir: pathToFileURL(dir + "/") } as Parameters<typeof hook>[0])

  quietly()
  await done(await site(valid))
  const broken = await site({
    "docs/v4/api/effect": `<a href="/docs/v4/api/effect/Missing">gone</a>`,
  })
  const error = await Promise.resolve(done(broken)).then(
    () => assert.fail("expected the build hook to fail"),
    (error: unknown) => error,
  )
  assert.instanceOf(error, Error)
  assert.include(error.message, "missing page /docs/v4/api/effect/Missing")
})

test("the standalone script exits non-zero only on failures", async () => {
  const run = promisify(execFile)
  const ok = await run(process.execPath, [script, await site(valid)])
  assert.include(ok.stdout, "Verified API reference links in 2 generated pages")

  const broken = await site({
    "docs/v4/api/effect": `<a href="/docs/v4/api/effect/Missing">gone</a>`,
  })
  const error = await run(process.execPath, [script, broken]).then(
    () => assert.fail("expected the script to fail"),
    (error: unknown) => error,
  )
  assert.propertyVal(error, "code", 1)
  assert.include(
    (error as { stderr: string }).stderr,
    "links to missing page /docs/v4/api/effect/Missing",
  )
})
