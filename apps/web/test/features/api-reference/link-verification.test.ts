import type { AstroUserConfig } from "astro"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, assert, test, vi } from "vite-plus/test"
import {
  apiReferenceLinkVerification,
  verifyApiReferenceLinks,
} from "../../../src/features/api-reference/link-verification.ts"

const roots: Array<string> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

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

const failureMessage = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => assert.fail("expected verification to fail"),
    (error: unknown) => error,
  )
  assert.instanceOf(error, Error)
  return error.message
}

const integrationNames = async (
  modulePath:
    | "../../../astro.config.ts"
    | "../../../api-renderer/astro.config.ts",
  env: Record<string, string | undefined>,
) => {
  vi.resetModules()
  vi.unstubAllEnvs()
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value)
  }
  const { default: config } = (await import(modulePath)) as {
    default: AstroUserConfig
  }
  return (config.integrations ?? [])
    .flat()
    .flatMap((plugin) => (plugin ? [plugin.name] : []))
}

const valid = {
  "docs/v4/api/effect": `<a href="/docs/v4/api/effect/Array#map">map</a>`,
  "docs/v4/api/effect/Array": `<h2 id="map">map</h2><code>module:effect/Array</code><pre>module:effect/Option</pre>`,
  "docs/v4/getting-started": `<a href="/docs/v4/api/missing">ignored</a>`,
}

test("passes when every API link reaches a page and fragment", async () => {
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
  const message = await failureMessage(verifyApiReferenceLinks(root))
  assert.include(message, "failed (3)")
  assert.include(message, "links to missing page /docs/v4/api/effect/Missing")
  assert.include(
    message,
    "links to missing fragment /docs/v4/api/effect/Array#flatMap",
  )
  assert.include(message, "unresolved references: module:effect/Option.some")
})

test("verifies links within an archive release and ignores links to other releases", async () => {
  const archive = {
    "docs/v4/api/releases/4.0.0": [
      `<a href="/docs/v4/api">current</a>`,
      `<a href="/docs/v4/api/releases/4.0.0-beta.1">other-release</a>`,
      `<a href="/docs/v4/api/releases/4.0.0/effect/Array#map">array</a>`,
    ].join(""),
    "docs/v4/api/releases/4.0.0/effect/Array": `<h2 id="map">map</h2>`,
  }
  assert.strictEqual(await verifyApiReferenceLinks(await site(archive)), 2)

  const broken = await site({
    ...archive,
    "docs/v4/api/releases/4.0.0": [
      `<a href="/docs/v4/api">current</a>`,
      `<a href="/docs/v4/api/releases/4.0.0/effect/Missing">missing</a>`,
      `<a href="/docs/v4/api/releases/4.0.0/effect/Array#flatMap">missing-fragment</a>`,
    ].join(""),
  })
  const message = await failureMessage(verifyApiReferenceLinks(broken))
  assert.include(message, "failed (2)")
  assert.include(
    message,
    "links to missing page /docs/v4/api/releases/4.0.0/effect/Missing",
  )
  assert.include(
    message,
    "links to missing fragment /docs/v4/api/releases/4.0.0/effect/Array#flatMap",
  )
})

test("the build hook verifies the directory Astro wrote", async () => {
  const hook = apiReferenceLinkVerification().hooks["astro:build:done"]
  assert.isDefined(hook)
  const info = vi.fn()
  const done = async (dir: string) => {
    await hook({
      dir: pathToFileURL(dir + "/"),
      logger: { info },
    } as unknown as Parameters<typeof hook>[0])
  }

  await done(await site(valid))
  assert.deepStrictEqual(info.mock.calls, [
    ["Verified API reference links in 2 generated pages"],
  ])

  const broken = await site({
    "docs/v4/api/effect": `<a href="/docs/v4/api/effect/Missing">gone</a>`,
  })
  assert.include(
    await failureMessage(done(broken)),
    "missing page /docs/v4/api/effect/Missing",
  )
})

test("website config verifies local builds and skips remote builds", async () => {
  const local = await integrationNames("../../../astro.config.ts", {
    API_REFERENCE_REMOTE: undefined,
  })
  assert.include(local, "api-pages")
  assert.deepStrictEqual(
    local.filter((name) => name === "api-reference-link-verification"),
    ["api-reference-link-verification"],
  )

  const remote = await integrationNames("../../../astro.config.ts", {
    API_REFERENCE_REMOTE: "true",
  })
  assert.notInclude(remote, "api-pages")
  assert.notInclude(remote, "api-reference-link-verification")
})

test.each([
  [
    "local",
    { API_REFERENCE_REMOTE: undefined, API_REFERENCE_RELEASE: undefined },
  ],
  [
    "remote",
    { API_REFERENCE_REMOTE: "true", API_REFERENCE_RELEASE: undefined },
  ],
  ["archive", { API_REFERENCE_REMOTE: "true", API_REFERENCE_RELEASE: "4.0.0" }],
])(
  "renderer config (%s) runs one verifier before prepareRender",
  async (_, env) => {
    const names = await integrationNames(
      "../../../api-renderer/astro.config.ts",
      env,
    )
    assert.deepStrictEqual(
      names.filter(
        (name) =>
          name === "api-reference-link-verification" || name === "api-renderer",
      ),
      ["api-reference-link-verification", "api-renderer"],
    )
  },
)
