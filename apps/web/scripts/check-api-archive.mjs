#!/usr/bin/env node

// Serves an exported JSON archive with local Astro dev, checks the HTTP
// contract, then loads the pages a reader sees in Chromium at phone and
// desktop widths. verify-api-archive.ts already resolves every link in the
// export, so this only renders a representative few pages.
//
//   API_REFERENCE_OUTPUT=<export dir> API_REFERENCE_RELEASE=4.2.0 \
//     node apps/web/scripts/check-api-archive.mjs

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readFile, stat } from "node:fs/promises"
import { createServer } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"

const output = process.env.API_REFERENCE_OUTPUT
const release = process.env.API_REFERENCE_RELEASE
assert.ok(
  output && path.isAbsolute(output),
  "Set API_REFERENCE_OUTPUT to the absolute export directory",
)
assert.ok(release, "Set API_REFERENCE_RELEASE to the exported version")
const channel = "v" + release.split(".")[0]
const root = `/docs/${channel}/api/releases/${release}`
const repo = fileURLToPath(new URL("../../../", import.meta.url))

// The largest module is the page most likely to time out or overflow.
const readJson = async (file) =>
  JSON.parse(await readFile(path.join(output, "archive/v1", file), "utf8"))
const pointer = await readJson(`${channel}/${release}.json`)
const index = await readJson(`datasets/${pointer.dataset}.json`)
assert.equal(index.release, release, "Exported index release")
let largest = { id: "", size: -1 }
for (const [id, digest] of Object.entries(index.objects)) {
  const { size } = await stat(
    path.join(output, "archive/v1/objects", digest + ".json"),
  )
  if (size > largest.size) largest = { id, size }
}

const pages = [
  { path: "", code: false },
  { path: "/effect", code: false },
  { path: "/effect/Option", code: true },
  { path: "/" + largest.id.slice(channel.length + 1), code: true },
]

// Ask the OS for a free port rather than guessing one.
const port = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once("error", reject)
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const origin = `http://127.0.0.1:${port}`

// The server runs in its own process group so Vite's children stop with it.
let server
const running = () => server?.exitCode === null && server.signalCode === null
const signalServer = (signal) => {
  try {
    process.kill(-server.pid, signal)
  } catch {}
}
async function stopServer() {
  if (!running()) return
  const exited = once(server, "exit")
  signalServer("SIGTERM")
  const timeout = new Promise((resolve) => setTimeout(resolve, 10_000).unref())
  await Promise.race([exited, timeout])
  if (running()) signalServer("SIGKILL")
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => {
    console.error(`Received ${signal}, stopping Astro dev`)
    void stopServer().finally(() => process.exit(code))
  })
}
process.once("exit", () => {
  if (running()) signalServer("SIGKILL")
})

async function waitForServer() {
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    if (!running()) throw new Error("Astro dev exited before it answered")
    try {
      const response = await fetch(
        `${origin}/docs/${channel}/api/releases.json`,
      )
      await response.body?.cancel()
      return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`Astro dev did not answer on ${origin}`)
}

async function checkHttp() {
  const releases = await fetch(`${origin}/docs/${channel}/api/releases.json`)
  assert.equal(releases.status, 200, "GET releases.json")
  const listed = await releases.json()
  assert.ok(listed.includes(release), `releases.json lists ${release}`)

  // HEAD answers from the release index without rendering.
  const head = await fetch(`${origin}${root}/effect/Option`, {
    method: "HEAD",
  })
  assert.equal(head.status, 200, "HEAD Option")
  const timing = head.headers.get("server-timing") ?? ""
  assert.match(timing, /\bindex;/, "HEAD Server-Timing reads the index")
  assert.doesNotMatch(timing, /\bastro;/, "HEAD does not render")

  for (const missing of [
    `${root}/effect/DoesNotExist`,
    `/docs/${channel}/api/releases/${channel.slice(1)}.0.0-missing/effect`,
  ]) {
    const response = await fetch(origin + missing)
    await response.body?.cancel()
    assert.equal(response.status, 404, `GET ${missing}`)
  }
}

// A cold dev server optimizes client dependencies on first use and answers
// requests for stale bundles with 504 until it finishes. Only those are
// retried; any other failure on the local origin fails the check.
const isOptimizerFailure = (failure) =>
  failure.status === 504 ||
  (failure.status === undefined && failure.url.includes("/node_modules/.vite/"))

async function load(page, url) {
  const deadline = Date.now() + 180_000
  for (;;) {
    const failed = []
    const onResponse = (response) => {
      if (response.url().startsWith(origin) && response.status() >= 400) {
        failed.push({ status: response.status(), url: response.url() })
      }
    }
    const onFailed = (request) => {
      if (request.url().startsWith(origin)) {
        failed.push({ error: request.failure()?.errorText, url: request.url() })
      }
    }
    page.on("response", onResponse)
    page.on("requestfailed", onFailed)
    let response
    try {
      response = await page.goto(url, { waitUntil: "load", timeout: 180_000 })
      await page.waitForLoadState("networkidle")
    } finally {
      page.off("response", onResponse)
      page.off("requestfailed", onFailed)
    }
    if (failed.length > 0 && failed.every(isOptimizerFailure)) {
      if (Date.now() < deadline) {
        console.error(`Retrying ${url} while Vite optimizes dependencies`)
        await new Promise((resolve) => setTimeout(resolve, 2_000))
        continue
      }
    }
    assert.deepEqual(failed, [], `Failed requests on ${url}`)
    assert.equal(response?.status(), 200, url)
    const headers = response.headers()
    assert.match(
      headers["server-timing"] ?? "",
      /\bastro;dur=/,
      `Server-Timing shows Astro rendered ${url}`,
    )
    assert.equal(
      headers["cache-tag"],
      `api-archive,api-archive-${channel}-${release}`,
      `Cache-Tag on ${url}`,
    )
    return
  }
}

async function checkPage(page, { path: suffix, code }, width) {
  const url = origin + root + suffix
  const where = `${url} at ${width}px`
  await load(page, url)

  // The sidebar and mobile navigation each carry a picker; one shows per width.
  const chip = page.getByRole("button", {
    name: `API release ${release}, archived. Change release`,
  })
  assert.equal(await chip.count(), 1, `Release picker on ${where}`)
  await chip.click()
  const selected = page
    .locator("[data-api-version-picker] a[aria-current=page]")
    .filter({ visible: true })
  await selected.waitFor()
  assert.equal(
    (await selected.textContent())?.trim().split(/\s+/)[0],
    release,
    `Selected release on ${where}`,
  )
  await page.keyboard.press("Escape")

  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    `Horizontal overflow on ${where}`,
  )
  if (!code) return

  // Highlighted code needs the shared stylesheet and script from /api-assets.
  const css = await page.evaluate(
    () =>
      [...document.styleSheets].filter(
        (sheet) =>
          sheet.href?.includes("/api-assets/") && sheet.cssRules.length > 0,
      ).length,
  )
  assert.ok(css > 0, `No /api-assets stylesheet applied on ${where}`)
  const block = page
    .locator(".expressive-code")
    .filter({ visible: true })
    .first()
  await block.scrollIntoViewIfNeeded()
  await block.hover()
  const copy = block.locator(".copy button")
  const expected = (await copy.getAttribute("data-code"))?.replaceAll(
    "\u007f",
    "\n",
  )
  assert.ok(expected, `Copy button carries code on ${where}`)
  await page.evaluate(() => navigator.clipboard.writeText(""))
  await copy.click()
  const copied = await page.waitForFunction(
    async () => (await navigator.clipboard.readText()) || undefined,
    undefined,
    { timeout: 10_000 },
  )
  assert.equal(await copied.jsonValue(), expected, `Copy button on ${where}`)
}

// Follow the links in the article body from the release index to Option.
async function navigate(page, width) {
  await load(page, origin + root)
  for (const target of [`${root}/effect`, `${root}/effect/Option`]) {
    await page.locator(`article a[href="${target}"]`).first().click()
    await page.waitForURL(origin + target)
  }
  assert.equal(
    (await page.locator("h1").first().textContent())?.trim(),
    "Option",
    `Navigation at ${width}px`,
  )
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
})
try {
  server = spawn(
    "vp",
    [
      "-C",
      "apps/web",
      "exec",
      "astro",
      "dev",
      "--ignore-lock",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      cwd: repo,
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        API_REFERENCE_REMOTE: "true",
        API_REFERENCE_JSON_ARCHIVES: "true",
        API_REFERENCE_LOCAL_BUCKET: output,
      },
    },
  )
  await waitForServer()
  await checkHttp()
  for (const width of [390, 1300]) {
    const context = await browser.newContext({
      viewport: { width, height: 840 },
    })
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin,
    })
    const page = await context.newPage()
    page.setDefaultTimeout(60_000)
    for (const entry of pages) {
      await checkPage(page, entry, width)
    }
    await navigate(page, width)
    await context.close()
  }
  console.log(
    JSON.stringify(
      { ok: true, release, pages: pages.map((p) => root + p.path), largest },
      null,
      2,
    ),
  )
} finally {
  await browser.close()
  await stopServer()
}
