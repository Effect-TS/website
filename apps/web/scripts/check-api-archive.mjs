import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"

const release = process.env.API_REFERENCE_RELEASE
assert.ok(release, "Set API_REFERENCE_RELEASE to the rendered version")
const channel = "v" + release.split(".")[0]
const root = new URL("../dist-api/", import.meta.url)
const manifest = JSON.parse(
  await readFile(new URL(channel + ".json", root), "utf8"),
)
assert.equal(manifest.release, release)
const files = new Set(manifest.files.map((file) => "/" + file.path))
const base = "/docs/" + channel + "/api"
const archive = base + "/releases/" + release

// Serve only what the publisher will upload. The website normally supplies
// the catalog and shared public assets, which aren't part of the archive.
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
})
try {
  for (const width of [390, 1300]) {
    const page = await browser.newPage({ viewport: { width, height: 840 } })
    const missing = new Set()
    await page.route("**/*", (route) => {
      const { pathname } = new URL(route.request().url())
      if (pathname === base + "/releases.json") {
        return route.fulfill({ json: [release] })
      }
      const path = pathname.startsWith(archive)
        ? pathname + "/index.html"
        : pathname
      if (files.has(path)) {
        return route.fulfill({
          path: fileURLToPath(new URL(path.slice(1), root)),
        })
      }
      if (path.startsWith("/api-assets/")) {
        missing.add(path)
      }
      return route.fulfill({ status: 404 })
    })
    for (const suffix of ["", "/effect/Option"]) {
      const url = "https://archive.test" + archive + suffix
      await page.goto(url)
      assert.deepEqual([...missing], [], "Missing archive assets on " + url)
      // The navbar and docs bar each carry a picker; one shows per width.
      const chip = page.getByRole("button", {
        name: `Docs version ${channel}, archived release ${release}. Change version or release`,
      })
      assert.equal(await chip.count(), 1, "Version picker on " + url)
      await chip.click()
      const selected = page
        .locator("[data-api-version-picker] a[aria-current=page]")
        .filter({ visible: true })
      await selected.waitFor()
      assert.equal(
        (await selected.textContent())?.trim().split(/\s+/)[0],
        release,
      )
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
        "Horizontal overflow on " + url + " at " + width,
      )
    }
    await page.close()
  }
} finally {
  await browser.close()
}
