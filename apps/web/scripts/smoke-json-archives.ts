#!/usr/bin/env node

// Checks a running Astro dev server that serves JSON archives from a local
// bucket. See packages/api-reference/JSON-ARCHIVES.md for the commands.
//
//   node apps/web/scripts/smoke-json-archives.ts [baseUrl]
//
// Unit tests cover caching, HEAD, errors and memoization against fixtures.
// This only confirms the real route renders real exported data end to end.

import * as assert from "node:assert/strict"

const baseUrl = (process.argv[2] ?? "http://127.0.0.1:4321").replace(/\/$/, "")
const channel = process.env.API_REFERENCE_CHANNEL ?? "v4"
const release = process.env.API_REFERENCE_RELEASE ?? "4.2.0"
const pkg = process.env.API_REFERENCE_SMOKE_PACKAGE ?? "effect"
const mod = process.env.API_REFERENCE_SMOKE_MODULE ?? "Array"
const root = `/docs/${channel}/api/releases/${release}`

async function request(
  pathname: string,
  method: "GET" | "HEAD" = "GET",
): Promise<Response> {
  try {
    return await fetch(`${baseUrl}${pathname}`, { method })
  } catch (cause) {
    throw new Error(`Cannot reach ${baseUrl}. Is Astro dev running?`, {
      cause,
    })
  }
}

async function page(pathname: string, timing: ReadonlyArray<string>) {
  const response = await request(pathname)
  const html = await response.text()
  assert.equal(response.status, 200, `GET ${pathname}: ${html.slice(0, 500)}`)
  const header = (name: string) => response.headers.get(name) ?? ""
  assert.match(header("content-type"), /text\/html/, `${pathname} type`)
  assert.match(header("cache-control"), /^public,/, `${pathname} cache`)
  assert.equal(
    header("cache-tag"),
    `api-archive,api-archive-${channel}-${release}`,
    `${pathname} Cache-Tag`,
  )
  for (const metric of timing) {
    assert.match(
      header("server-timing"),
      new RegExp(`(^|, )${metric}[;,]`),
      `${pathname} Server-Timing missing ${metric}`,
    )
  }
  for (const needle of [
    "data-api-version-picker",
    `data-version="${channel}"`,
    `data-release="${release}"`,
    `aria-label="Docs version ${channel}, archived release ${release}. Change version or release"`,
    // The archive notice links back to the same page in the latest release.
    `data-release-target="/docs/${channel}/api"`,
  ]) {
    assert.ok(html.includes(needle), `${pathname} version picker: ${needle}`)
  }
  return html
}

function archiveLinks(html: string): ReadonlySet<string> {
  const links = new Set<string>()
  for (const [, href] of html.matchAll(/href="([^"#?]+)/g)) {
    if (href?.startsWith(`${root}/`)) {
      links.add(href)
    }
  }
  return links
}

const releasesPath = `/docs/${channel}/api/releases.json`
const releases = await request(releasesPath)
assert.equal(releases.status, 200, `GET ${releasesPath}`)
const listed: unknown = await releases.json()
assert.ok(
  Array.isArray(listed) && listed.includes(release),
  `${releasesPath} does not list ${release}: ${JSON.stringify(listed)}`,
)

// Discover the package and module by following links, as a reader would.
const index = await page(root, ["pointer", "index", "astro"])
assert.ok(archiveLinks(index).has(`${root}/${pkg}`), `index links to ${pkg}`)

const packageHtml = await page(`${root}/${pkg}`, ["pointer", "index", "astro"])
const modulePath = `${root}/${pkg}/${mod}`
assert.ok(archiveLinks(packageHtml).has(modulePath), `${pkg} links to ${mod}`)

const moduleHtml = await page(modulePath, [
  "pointer",
  "index",
  "module",
  "astro",
])
assert.equal(
  moduleHtml.match(/<h1[^>]*>([^<]+)/)?.[1]?.trim(),
  mod.split("/").at(-1),
  `${mod} heading`,
)
const codeBlocks = moduleHtml.match(/class="expressive-code/g)?.length ?? 0
assert.ok(codeBlocks > 0, `${modulePath} has no highlighted code`)

// Shared highlighting assets come from the bucket, not the Astro build.
const assets = [...new Set(moduleHtml.match(/\/api-assets\/[\w.-]+/g) ?? [])]
assert.ok(
  assets.some((asset) => asset.endsWith(".css")),
  `${modulePath} references no /api-assets stylesheet`,
)
for (const asset of assets) {
  const response = await request(asset)
  const body = await response.arrayBuffer()
  assert.equal(response.status, 200, `GET ${asset}`)
  assert.ok(body.byteLength > 0, `GET ${asset} is empty`)
}

// HEAD answers from the release index without rendering, so it is cheap to
// confirm every archive link on the module page resolves.
const links = [...archiveLinks(moduleHtml)]
for (const link of links) {
  const response = await request(link, "HEAD")
  assert.equal(response.status, 200, `HEAD ${link} (linked from ${modulePath})`)
}

for (const missing of [
  `${root}/${pkg}/DoesNotExistInSmoke`,
  `/docs/${channel}/api/releases/${channel.slice(1)}.0.0-missing/${pkg}/${mod}`,
]) {
  const response = await request(missing)
  await response.body?.cancel()
  assert.equal(response.status, 404, `GET ${missing}`)
}

console.log(
  JSON.stringify(
    {
      ok: true,
      baseUrl,
      release,
      module: modulePath,
      codeBlocks,
      assets,
      linksChecked: links.length,
    },
    null,
    2,
  ),
)
