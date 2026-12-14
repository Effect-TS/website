import type { AstroIntegration } from "astro"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Fails the build when generated API reference pages hold unresolved `module:`
 * references or link to missing pages or fragments. It runs once the static
 * output exists, before `prepareRender` writes a render manifest and before
 * Alchemy uploads assets. `astro dev` never runs it.
 */
export function apiReferenceLinkVerification(): AstroIntegration {
  return {
    name: "api-reference-link-verification",
    hooks: {
      "astro:build:done": async ({ dir, logger }) => {
        const verified = await verifyApiReferenceLinks(fileURLToPath(dir))
        logger.info(
          `Verified API reference links in ${verified} generated pages`,
        )
      },
    },
  }
}

/**
 * Checks that generated API reference pages under `<root>/docs` hold no
 * unresolved `module:` references and that their API links reach existing
 * pages and fragments. Throws an error listing the failures and resolves to
 * the number of API reference pages checked.
 */
export async function verifyApiReferenceLinks(root: string): Promise<number> {
  const staticRoot = path.resolve(root)
  const apiRoot = path.join(staticRoot, "docs")
  const htmlByPath = new Map<string, string>()
  const failures: Array<string> = []
  const relative = (filePath: string) => path.relative(staticRoot, filePath)
  const loadHtml = async (filePath: string): Promise<string | undefined> => {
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
    const archiveRelease = pagePath.match(
      /[/\\]api[/\\]releases[/\\]([^/\\]+)[/\\]/,
    )?.[1]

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
      if (archiveRelease !== undefined) {
        const archivePrefix = `/api/releases/${archiveRelease}`
        if (
          !url.pathname.endsWith(archivePrefix) &&
          !url.pathname.includes(`${archivePrefix}/`)
        ) {
          continue
        }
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

  return htmlByPath.size
}

async function htmlFiles(directory: string): Promise<Array<string>> {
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

async function readHtml(filePath: string): Promise<string | undefined> {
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
