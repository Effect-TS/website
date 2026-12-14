import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await verifyApiReferenceLinks(
    process.argv[2] ??
      fileURLToPath(new URL("../dist/client", import.meta.url)),
  )
}

/**
 * Checks that generated API reference pages under `<root>/docs` hold no
 * unresolved `module:` references and that their API links reach existing
 * pages and fragments. Throws an error listing the failures.
 *
 * Runs standalone (`node verify-api-reference-links.mjs <dir>`) and from the
 * website build's `astro:build:done` hook.
 *
 * @param {string} root The static output directory.
 * @returns {Promise<number>} The number of API reference pages checked.
 */
export async function verifyApiReferenceLinks(root) {
  const staticRoot = path.resolve(root)
  const apiRoot = path.join(staticRoot, "docs")
  /** @type {Map<string, string>} */
  const htmlByPath = new Map()
  /** @type {Array<string>} */
  const failures = []
  const relative = (/** @type {string} */ filePath) =>
    path.relative(staticRoot, filePath)
  const loadHtml = async (/** @type {string} */ filePath) => {
    const cached = htmlByPath.get(filePath)
    if (cached !== undefined) {
      return cached
    }
    const html = await readHtml(filePath)
    if (html !== undefined) {
      htmlByPath.set(filePath, html)
    }
    return html
  }

  for (const filePath of await htmlFiles(apiRoot)) {
    const pagePath = relative(filePath)
    if (!/[/\\]api[/\\]/.test(pagePath)) {
      continue
    }
    // An earlier link may already have loaded this page as its target. A page
    // that disappeared since the directory listing still fails the read.
    let html = htmlByPath.get(filePath)
    if (html === undefined) {
      html = await readFile(filePath, "utf8")
      htmlByPath.set(filePath, html)
    }
    const archive = pagePath.match(/[/\\]api[/\\]releases[/\\]([^/\\]+)[/\\]/)

    const visibleHtml = html
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, "")
      .replace(/<code\b[\s\S]*?<\/code>/gi, "")
      .replace(/<[^>]+>/g, "")
    const unresolved = visibleHtml.match(
      /\bmodule:[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9_$-]+)?/g,
    )
    if (unresolved !== null) {
      failures.push(
        `${pagePath} contains unresolved references: ${[...new Set(unresolved)].join(", ")}`,
      )
    }

    for (const match of html.matchAll(
      /href="(\/docs\/v[34]\/api(?:\/[^"#?]+)?(?:#[^"]+)?)"/g,
    )) {
      const href = match[1]
      if (href === undefined) {
        continue
      }
      const url = new URL(href, "https://effect.website")
      if (archive && !url.pathname.includes(`/api/releases/${archive[1]}`)) {
        continue
      }
      const targetPath = path.join(
        staticRoot,
        decodeURIComponent(url.pathname),
        "index.html",
      )
      const targetHtml = await loadHtml(targetPath)
      if (targetHtml === undefined) {
        failures.push(`${pagePath} links to missing page ${href}`)
        continue
      }
      if (url.hash.length === 0) {
        continue
      }
      const fragment = decodeURIComponent(url.hash.slice(1))
      if (!targetHtml.includes(`id="${fragment}"`)) {
        failures.push(`${pagePath} links to missing fragment ${href}`)
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `API reference link verification failed (${failures.length}):\n${failures
        .slice(0, 50)
        .map((failure) => `- ${failure}`)
        .join(
          "\n",
        )}${failures.length > 50 ? `\n- ...and ${failures.length - 50} more` : ""}`,
    )
  }

  console.log(
    `Verified API reference links in ${htmlByPath.size} generated pages`,
  )
  return htmlByPath.size
}

/** @returns {Promise<Array<string>>} */
async function htmlFiles(/** @type {string} */ directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        return htmlFiles(entryPath)
      }
      return entry.isFile() && entry.name === "index.html" ? [entryPath] : []
    }),
  )
  return files.flat()
}

/** @returns {Promise<string | undefined>} */
async function readHtml(/** @type {string} */ filePath) {
  try {
    return await readFile(filePath, "utf8")
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return undefined
    }
    throw error
  }
}
