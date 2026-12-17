import * as Compiler from "@astrojs/compiler-rs"
import * as Dataset from "@website/api-reference/Dataset"
import { experimental_AstroContainer as AstroContainer } from "astro/container"
import { createComponent, render } from "astro/runtime/server/index.js"
import * as Schema from "effect/Schema"
import * as Fs from "node:fs"
import * as Path from "node:path"
import * as Url from "node:url"
import { createServer, type ViteDevServer } from "vite-plus"
import {
  afterAll,
  assert,
  beforeAll,
  describe,
  expect,
  test,
} from "vite-plus/test"
import { makeEntry } from "./archive-test-helpers"

const webRoot = Url.fileURLToPath(new URL("../../..", import.meta.url))
const webSrc = Path.join(webRoot, "src")
const apiFeatureDir = Path.join(webSrc, "features/api-reference")
const archivePagePath = Path.join(apiFeatureDir, "pages/Archive.astro")

const FakeCode = createComponent(
  (_result, props: Record<string, unknown>) =>
    render`<div data-injected-code data-lang="${props.lang}" data-meta="${props.meta}">${props.code}</div>`,
)

const makeUiDocument = (oversizedSignature?: string) =>
  Schema.decodeSync(Dataset.ModuleDocument)({
    commentHtml: "<p>Array utilities.</p>",
    examples: [
      {
        language: "typescript",
        ownerName: "Array",
        title: "Module usage",
        source: "import * as Arr from 'effect/Array'",
      },
    ],
    since: "4.0.0",
    stability: "unstable",
    sourceUrl:
      "https://github.com/Effect-TS/effect/blob/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/packages/effect/src/Array.ts#L1",
    declarationCount: oversizedSignature ? 2 : 1,
    groups: [
      {
        name: "Mapping",
        slug: "mapping",
        declarations: [
          {
            anchor: "map",
            category: "Mapping",
            kind: "function",
            name: "map",
            signature:
              "export declare const map: <A, B>(f: (a: A) => B) => (self: ReadonlyArray<A>) => Array<B>",
            typeKind: "function",
            commentHtml: "<p>Transforms each element.</p>",
            since: "4.0.0",
            examples: [
              {
                language: "typescript",
                ownerName: "map",
                title: "Double numbers",
                source: "Arr.map([1, 2], (n) => n * 2)",
              },
              {
                language: "typescript",
                ownerName: "map",
                source: "Arr.map(['a'], (s) => s.toUpperCase())",
              },
            ],
          },
          ...(oversizedSignature
            ? [
                {
                  anchor: "huge",
                  category: "Mapping",
                  kind: "type",
                  name: "HugeCodec",
                  signature: oversizedSignature,
                  examples: [],
                },
              ]
            : []),
        ],
      },
    ],
  })

const IMPORT_SPECIFIER =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g

function resolveLocalFile(
  fromFile: string,
  specifier: string,
): string | undefined {
  const base = specifier.startsWith("@/")
    ? Path.join(webSrc, specifier.slice(2))
    : specifier.startsWith(".")
      ? Path.resolve(Path.dirname(fromFile), specifier)
      : undefined
  if (!base) {
    return undefined
  }
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.astro`,
    Path.join(base, "index.ts"),
    Path.join(base, "index.tsx"),
  ]
  return candidates.find(
    (candidate) => Fs.existsSync(candidate) && Fs.statSync(candidate).isFile(),
  )
}

function collectReachableImports(entryFile: string) {
  const visited = new Set<string>()
  const specifiers: Array<{
    readonly from: string
    readonly specifier: string
  }> = []
  const queue = [entryFile]

  while (queue.length > 0) {
    const file = queue.pop()!
    if (visited.has(file)) {
      continue
    }
    visited.add(file)
    if (!/\.(?:astro|ts|tsx|mts|js|mjs)$/.test(file)) {
      continue
    }

    const source = Fs.readFileSync(file, "utf8")
    const code = file.endsWith(".astro")
      ? Compiler.transform(source, { filename: file }).code
      : source

    for (const match of code.matchAll(IMPORT_SPECIFIER)) {
      const specifier = match[1] ?? match[2]
      if (!specifier) {
        continue
      }
      specifiers.push({ from: file, specifier })
      const resolved = resolveLocalFile(file, specifier)
      if (resolved && !visited.has(resolved)) {
        queue.push(resolved)
      }
    }
  }

  return { files: visited, specifiers }
}

const STUB_MODULES: Record<string, string> = {
  "\0stub:astro-runtime":
    'export * from "astro/compiler-runtime"; export const createMetadata = () => ({});',
  "\0stub:lucide-astro": `
import { createComponent, render } from "astro/runtime/server/index.js"
const Icon = createComponent((_result, props) => render\`<svg data-stub-icon class="\${props.class ?? ""}"></svg>\`)
export const ArrowRight = Icon, Link = Icon, Search = Icon, ChevronDown = Icon, ChevronRight = Icon, BookOpen = Icon, Braces = Icon, Check = Icon, Rocket = Icon
`,
  "\0stub:svg": `
import { createComponent, render } from "astro/runtime/server/index.js"
export default createComponent((_result, props) => render\`<svg data-stub-svg class="\${props.class ?? ""}"></svg>\`)
`,
  "\0stub:astro-assets": `
import { createComponent, render } from "astro/runtime/server/index.js"
export const Font = createComponent(() => render\`\`)
`,
  "\0stub:astro-env-client":
    "export const PUBLIC_POSTHOG_API_HOST = undefined; export const PUBLIC_POSTHOG_KEY = undefined;",
  "\0stub:og-version": 'export default "test-og-version"',
  "\0stub:css": "export default ''",
  "\0stub:DocShell": `
import { createComponent, render, renderSlot } from "astro/runtime/server/index.js"
export default createComponent((result, props, slots) => render\`<!doctype html>
<html data-version="\${props.version}" data-title="\${props.title ?? ""}" data-og-version="\${props.ogImageVersion ?? ""}" data-api-release="\${props.apiRelease?.release ?? ""}">
  <body>
    <div data-slot-mobile-nav>\${renderSlot(result, slots["mobile-nav"])}</div>
    <div data-slot-sidebar>\${renderSlot(result, slots.sidebar)}</div>
    <main>\${renderSlot(result, slots.default)}</main>
    <div data-slot-toc>\${renderSlot(result, slots.toc)}</div>
  </body>
</html>\`)
`,
}

const EXACT_STUB_IDS: Record<string, string> = {
  "virtual:test-astro-runtime": "\0stub:astro-runtime",
  "@lucide/astro": "\0stub:lucide-astro",
  "@/layouts/DocShell.astro": "\0stub:DocShell",
  "astro:env/client": "\0stub:astro-env-client",
  "astro:assets": "\0stub:astro-assets",
  "virtual:open-graph-renderer-version": "\0stub:og-version",
}

describe("api-reference SSR archive UI", () => {
  let vite: ViteDevServer
  let container: AstroContainer

  beforeAll(async () => {
    vite = await createServer({
      root: webRoot,
      configFile: false,
      logLevel: "error",
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
      resolve: { alias: { "@/": `${webSrc}/` } },
      plugins: [
        {
          name: "test-astro-ssr-harness",
          enforce: "pre",
          resolveId(id) {
            if (id in EXACT_STUB_IDS) return EXACT_STUB_IDS[id]
            if (id.endsWith("/layouts/DocShell.astro")) return "\0stub:DocShell"
            if (id.endsWith(".svg")) return "\0stub:svg"
            if (id.endsWith(".css")) return "\0stub:css"
            return undefined
          },
          load: (id) => STUB_MODULES[id],
          transform(code, id) {
            if (id.startsWith("\0")) return undefined
            const cleanId = id.split("?")[0] ?? id
            if (!cleanId.endsWith(".astro")) return undefined
            const compiled = Compiler.transform(code, {
              filename: cleanId,
              internalURL: "virtual:test-astro-runtime",
              resultScopedSlot: true,
            })
            return { code: compiled.code, map: null }
          },
        },
      ],
    })
    container = await AstroContainer.create({
      astroConfig: { site: "https://effect.website", trailingSlash: "never" },
    })
  })

  afterAll(async () => {
    await vite?.close()
  })

  test("dynamic Archive.astro graph never imports expressive-code, virtual:api-dataset, or Node-only code", () => {
    const { files, specifiers } = collectReachableImports(archivePagePath)

    const forbidden = specifiers.filter(({ specifier }) =>
      /astro-expressive-code|rehype-expressive-code|@expressive-code\/|\bshiki\b|virtual:api-dataset|@effect\/platform-node|^node:|\/dataset(?:\.ts)?$|\/cache-key(?:\.ts)?$/.test(
        specifier,
      ),
    )

    assert.deepEqual(
      forbidden,
      [],
      `Archive.astro must not import highlighter, virtual dataset, or Node-only modules: ${JSON.stringify(forbidden)}`,
    )
    for (const file of [
      "ApiIndexView.astro",
      "ApiPackageView.astro",
      "ApiModuleView.astro",
      "ApiDeclaration.astro",
      "ApiCodeExample.astro",
    ]) {
      assert.isTrue(files.has(Path.join(apiFeatureDir, file)), file)
    }
    assert.isFalse(files.has(Path.join(apiFeatureDir, "dataset.ts")))
    assert.isFalse(files.has(Path.join(apiFeatureDir, "cache-key.ts")))
  })

  test("static pages keep prerender=true, getStaticPaths, cacheKey, and static Code injection", () => {
    for (const page of ["Index.astro", "Package.astro", "Module.astro"]) {
      const source = Fs.readFileSync(
        Path.join(apiFeatureDir, "pages", page),
        "utf8",
      )
      assert.include(source, "export const prerender = true", page)
      assert.include(source, "export const getStaticPaths", page)
      assert.include(source, "cacheKey:", page)
    }

    const moduleSource = Fs.readFileSync(
      Path.join(apiFeatureDir, "pages/Module.astro"),
      "utf8",
    )
    assert.include(
      moduleSource,
      'import { Code } from "astro-expressive-code/components"',
    )
    assert.include(moduleSource, "Code={Code}")

    const archiveSource = Fs.readFileSync(archivePagePath, "utf8")
    assert.include(archiveSource, "export const prerender = false")
    assert.include(
      archiveSource,
      'import type { ArchivePage } from "../archive"',
    )
    assert.notInclude(archiveSource, "astro-expressive-code")
  })

  test(
    "ApiCodeExample renders precompiled snippets, injected Code, and rejects missing snippets",
    { timeout: 30_000 },
    async () => {
      const mod = await vite.ssrLoadModule(
        Path.join(apiFeatureDir, "ApiCodeExample.astro"),
      )
      const example: Dataset.ApiCodeExample = {
        language: "typescript",
        ownerName: "Array",
        title: "Quick start",
        source: "const x = 1 < 2",
      }

      const withSnippet = await container.renderToString(mod.default, {
        props: {
          example,
          snippetHtml:
            '<div class="expressive-code" data-precompiled="example">OK</div>',
        },
      })
      assert.include(withSnippet, 'data-precompiled="example"')
      assert.include(withSnippet, "Quick start")

      const withInjectedCode = await container.renderToString(mod.default, {
        props: { example, Code: FakeCode },
      })
      assert.include(withInjectedCode, "data-injected-code")
      assert.include(withInjectedCode, 'data-lang="typescript"')
      assert.include(withInjectedCode, 'data-meta="showLineNumbers=false"')
      assert.include(withInjectedCode, "const x = 1 &lt; 2")

      for (const props of [{ example }, { example, snippetHtml: "" }]) {
        await expect(
          container.renderToString(mod.default, { props }),
        ).rejects.toThrow("Missing precompiled snippet for example of Array")
      }
    },
  )

  test("ApiDeclaration uses snippet keys, injected Code, fails on missing snippets, and preserves >100k signature fallback", async () => {
    const mod = await vite.ssrLoadModule(
      Path.join(apiFeatureDir, "ApiDeclaration.astro"),
    )
    const doc = makeUiDocument("x".repeat(100_001))
    const mapDecl = doc.groups[0].declarations[0]
    const hugeDecl = doc.groups[0].declarations[1]

    const renderedSnippets = await container.renderToString(mod.default, {
      props: {
        declaration: mapDecl,
        snippets: {
          "signature:map":
            '<div class="expressive-code" data-snip="sig-map">SIG</div>',
          "example:map:0":
            '<div class="expressive-code" data-snip="ex-map-0">EX0</div>',
          "example:map:1":
            '<div class="expressive-code" data-snip="ex-map-1">EX1</div>',
        },
      },
    })
    assert.include(renderedSnippets, 'data-snip="sig-map"')
    assert.include(renderedSnippets, 'data-snip="ex-map-0"')
    assert.include(renderedSnippets, 'data-snip="ex-map-1"')

    await expect(
      container.renderToString(mod.default, {
        props: {
          declaration: mapDecl,
          snippets: {
            "example:map:0": "<div>EX0</div>",
            "example:map:1": "<div>EX1</div>",
          },
        },
      }),
    ).rejects.toThrow('Missing precompiled snippet "signature:map"')

    await expect(
      container.renderToString(mod.default, {
        props: {
          declaration: mapDecl,
          snippets: {
            "signature:map": "<div>SIG</div>",
            "example:map:0": "<div>EX0</div>",
          },
        },
      }),
    ).rejects.toThrow('Missing precompiled snippet "example:map:1"')

    const renderedStatic = await container.renderToString(mod.default, {
      props: { declaration: mapDecl, Code: FakeCode },
    })
    assert.include(
      renderedStatic,
      'data-meta="showLineNumbers=false playground=false"',
    )
    assert.include(renderedStatic, 'data-meta="showLineNumbers=false"')

    // >100,000 signature always renders <details> fallback even with snippets or Code passed.
    for (const props of [
      { declaration: hugeDecl, snippets: {} },
      {
        declaration: hugeDecl,
        snippets: { "signature:huge": "<div data-should-not-render>NO</div>" },
      },
      { declaration: hugeDecl, Code: FakeCode },
    ]) {
      const html = await container.renderToString(mod.default, { props })
      assert.include(html, "<details>")
      assert.include(html, "Show full signature (100,001")
      assert.notInclude(html, "data-should-not-render")
      assert.notInclude(html, "data-injected-code")
    }
  })

  test("Archive.astro renders Index, Package, Module modes and returns 404 when locals missing", async () => {
    const archiveMod = await vite.ssrLoadModule(archivePagePath)
    assert.equal(archiveMod.prerender, false)

    const entries = [
      makeEntry({ modulePath: "Array", packageModuleCount: 2 }),
      makeEntry({
        modulePath: "unstable/http/HttpClient",
        packageModuleCount: 2,
      }),
      makeEntry({
        packageName: "@effect/platform-node",
        packageSlug: "platform-node",
        modulePath: "NodeFileSystem",
        packageModuleCount: 1,
      }),
    ]
    const renderArchive = (path: string, apiArchive?: object) =>
      container.renderToString(archiveMod.default, {
        request: new Request(`https://effect.website${path}`),
        locals: apiArchive ? { apiArchive } : {},
      })
    const renderArchiveRes = (path: string, apiArchive?: object) =>
      container.renderToResponse(archiveMod.default, {
        request: new Request(`https://effect.website${path}`),
        locals: apiArchive ? { apiArchive } : {},
      })

    assert.equal(
      (await renderArchiveRes("/docs/v4/api/releases/4.2.0")).status,
      404,
    )

    const indexHtml = await renderArchive("/docs/v4/api/releases/4.2.0", {
      channel: "v4",
      release: "4.2.0",
      entries,
    })
    assert.include(indexHtml, 'data-title="Effect v4 API Reference"')
    assert.include(indexHtml, 'data-api-release="4.2.0"')
    assert.include(indexHtml, 'href="/docs/v4/api/releases/4.2.0/effect"')
    assert.include(
      indexHtml,
      'href="/docs/v4/api/releases/4.2.0/platform-node"',
    )
    assert.include(indexHtml, 'data-package-name="@effect/platform-node"')

    const packageHtml = await renderArchive(
      "/docs/v4/api/releases/4.2.0/effect",
      { channel: "v4", release: "4.2.0", entries, packageSlug: "effect" },
    )
    assert.include(packageHtml, 'data-title="effect API Reference | Effect"')
    assert.include(packageHtml, 'data-api-release="4.2.0"')
    assert.include(
      packageHtml,
      'href="/docs/v4/api/releases/4.2.0/effect/Array"',
    )
    assert.include(
      packageHtml,
      'href="/docs/v4/api/releases/4.2.0/effect/unstable/http/HttpClient"',
    )
    assert.include(packageHtml, "2 modules")

    assert.equal(
      (
        await renderArchiveRes("/docs/v4/api/releases/4.2.0/missing", {
          channel: "v4",
          release: "4.2.0",
          entries,
          packageSlug: "missing",
        })
      ).status,
      404,
    )

    const moduleHtml = await renderArchive(
      "/docs/v4/api/releases/4.2.0/effect/Array",
      {
        channel: "v4",
        release: "4.2.0",
        entries,
        entry: entries[0],
        packageSlug: "effect",
        document: makeUiDocument("z".repeat(100_005)),
        snippets: {
          "module:0":
            '<div class="expressive-code" data-snip="module-0">MOD0</div>',
          "signature:map":
            '<div class="expressive-code" data-snip="signature-map">SIGMAP</div>',
          "example:map:0":
            '<div class="expressive-code" data-snip="example-map-0">EXMAP0</div>',
          "example:map:1":
            '<div class="expressive-code" data-snip="example-map-1">EXMAP1</div>',
        },
      },
    )
    assert.include(moduleHtml, 'data-title="Array API Reference | Effect"')
    assert.include(moduleHtml, 'data-api-release="4.2.0"')
    // The docs bar carries the picker on phones, naming the archived release.
    assert.include(moduleHtml, "data-api-version-picker")
    assert.include(moduleHtml, 'data-release="4.2.0"')
    assert.include(
      moduleHtml,
      'aria-label="Docs version v4, archived release 4.2.0. Change version or release"',
    )
    assert.include(moduleHtml, 'href="/docs/v4/api/releases/4.2.0/effect"')
    assert.include(moduleHtml, 'data-snip="module-0"')
    assert.include(moduleHtml, 'data-snip="signature-map"')
    assert.include(moduleHtml, 'data-snip="example-map-0"')
    assert.include(moduleHtml, 'data-snip="example-map-1"')
    assert.include(moduleHtml, "Show full signature (100,005")
    assert.include(moduleHtml, 'href="#mapping"')
  })

  test("Archive.astro fails clearly on missing required precompiled snippets", async () => {
    const archiveMod = await vite.ssrLoadModule(archivePagePath)
    const entries = [makeEntry({ modulePath: "Array", packageModuleCount: 1 })]
    const base = {
      channel: "v4",
      release: "4.2.0",
      entries,
      entry: entries[0],
      packageSlug: "effect",
      document: makeUiDocument("z".repeat(100_005)),
    }
    const renderMod = (apiArchive: object) =>
      container.renderToString(archiveMod.default, {
        request: new Request(
          "https://effect.website/docs/v4/api/releases/4.2.0/effect/Array",
        ),
        locals: { apiArchive },
      })

    await expect(renderMod(base)).rejects.toThrow(
      "Missing precompiled snippets for archive entry v4/effect/Array",
    )
    await expect(
      renderMod({
        ...base,
        snippets: {
          "module:0": "<div>MOD0</div>",
          "example:map:0": "<div>EXMAP0</div>",
          "example:map:1": "<div>EXMAP1</div>",
        },
      }),
    ).rejects.toThrow(
      'Missing precompiled snippet "signature:map" for module v4/effect/Array',
    )
  })

  test("ApiModuleView supports static Code injection and rejects missing dynamic snippets while preserving >100k fallback", async () => {
    const mod = await vite.ssrLoadModule(
      Path.join(apiFeatureDir, "ApiModuleView.astro"),
    )
    const navMod = await vite.ssrLoadModule(
      Path.join(apiFeatureDir, "navigation.ts"),
    )
    const entries = [makeEntry({ modulePath: "Array", packageModuleCount: 1 })]
    const { navigation } = navMod.navigationIndex(entries, undefined)
    const moduleDoc = makeUiDocument("z".repeat(100_001))

    const staticHtml = await container.renderToString(mod.default, {
      props: {
        entry: entries[0],
        apiModule: moduleDoc,
        release: undefined,
        navigation: navigation("v4", "effect", entries[0]),
        Code: FakeCode,
      },
    })
    assert.include(staticHtml, 'href="/docs/v4/api/effect"')
    assert.include(staticHtml, "data-injected-code")
    assert.include(staticHtml, "import * as Arr from &#39;effect/Array&#39;")
    assert.include(
      staticHtml,
      'data-meta="showLineNumbers=false playground=false"',
    )
    assert.include(staticHtml, "Show full signature (100,001")

    await expect(
      container.renderToString(mod.default, {
        props: {
          entry: entries[0],
          apiModule: moduleDoc,
          release: "4.2.0",
          navigation: navigation("v4", "effect", entries[0]),
          snippets: {},
        },
      }),
    ).rejects.toThrow(
      'Missing precompiled snippet "module:0" for module v4/effect/Array',
    )

    const hugeOnlyDoc = Schema.decodeSync(Dataset.ModuleDocument)({
      examples: [],
      declarationCount: 1,
      groups: [
        {
          name: "Codecs",
          slug: "codecs",
          declarations: [
            {
              anchor: "huge",
              category: "Codecs",
              kind: "type",
              name: "HugeCodec",
              signature: "z".repeat(100_001),
              examples: [],
            },
          ],
        },
      ],
    })
    const hugeOnlyHtml = await container.renderToString(mod.default, {
      props: {
        entry: entries[0],
        apiModule: hugeOnlyDoc,
        release: "4.2.0",
        navigation: navigation("v4", "effect", entries[0]),
        snippets: {},
      },
    })
    assert.include(hugeOnlyHtml, "<details>")
    assert.include(hugeOnlyHtml, "Show full signature (100,001")
  })

  test("ApiVersionPicker names the release on the chip and the archive notice links back to latest", async () => {
    const picker = await vite.ssrLoadModule(
      Path.join(apiFeatureDir, "ApiVersionPicker.astro"),
    )
    const links = [
      {
        version: "v4",
        label: "v4",
        href: "/docs/v4/api/effect",
        current: true,
      },
      {
        version: "v3",
        label: "v3",
        href: "/docs/v3/api/effect",
        current: false,
      },
    ]
    const render = (props: object) =>
      container.renderToString(picker.default, {
        props: { id: "menu", version: "v4", links, ...props },
      })

    const latest = await render({
      context: { release: undefined, current: { v4: "4.2.0", v3: "3.21.4" } },
    })
    assert.include(
      latest,
      'aria-label="Docs version v4, latest release 4.2.0. Change version or release"',
    )
    assert.include(latest, "· 4.2.0")
    assert.include(latest, "Previous · 3.21.4")
    assert.include(
      latest,
      'data-current="{&quot;v4&quot;:&quot;4.2.0&quot;,&quot;v3&quot;:&quot;3.21.4&quot;}"',
    )
    assert.include(
      latest,
      'data-major="v4" data-picker-item aria-pressed="true"',
    )
    assert.notInclude(latest, "data-release=")

    // Phones keep only the major on the chip, so the section tabs fit.
    const compact = await render({
      context: { release: "4.0.0", current: {} },
      compact: true,
    })
    assert.notInclude(compact.split("</button>")[0], "· 4.0.0")
    assert.include(compact, 'data-release="4.0.0"')
    assert.include(compact, "· current")

    const notice = await vite.ssrLoadModule(
      Path.join(webSrc, "components/docs/DocsVersionNotice.astro"),
    )
    const archived = await container.renderToString(notice.default, {
      props: {
        version: "v4",
        release: "4.0.0",
        latest: { label: "latest v4", href: "/docs/v4/api" },
      },
    })
    assert.include(archived, "an archived release")
    assert.include(archived, 'data-release-target="/docs/v4/api"')
    const previous = await container.renderToString(notice.default, {
      props: { version: "v3", latest: { label: "v4", href: "/docs/v4" } },
    })
    assert.include(previous, "a previous version of")
    assert.notInclude(previous, "data-release-target")
  })
})
