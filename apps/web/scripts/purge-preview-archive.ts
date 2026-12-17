#!/usr/bin/env node

// Asks the isolated prototype preview Worker to hard purge its cached archived
// API pages, so they render again with the newly deployed UI and the newly
// seeded archive. Fails closed: any doubt about the target or the result exits
// non-zero, and the secret never appears in output.

import { fileURLToPath } from "node:url"

export const PURGE_PATH = "/_internal/purge-api-archive"

export interface PurgeOptions {
  readonly workerUrl: string | undefined
  readonly secret: string | undefined
  readonly attempts?: number
  readonly delayMs?: number
  readonly fetch?: typeof globalThis.fetch
  readonly sleep?: (ms: number) => Promise<void>
  readonly log?: (message: string) => void
}

export const purgeEndpoint = (workerUrl: string | undefined): URL => {
  let url: URL
  try {
    url = new URL(workerUrl ?? "")
  } catch {
    throw new Error("PREVIEW_WORKER_URL is not a valid URL")
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    !url.hostname.endsWith(".workers.dev") ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "PREVIEW_WORKER_URL must be a bare https://*.workers.dev preview URL",
    )
  }
  return new URL(PURGE_PATH, url.origin)
}

export const purgePreviewArchive = async ({
  workerUrl,
  secret,
  attempts = 6,
  delayMs = 5_000,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (message) => console.log(message),
}: PurgeOptions): Promise<void> => {
  const endpoint = purgeEndpoint(workerUrl)
  if (secret === undefined || secret.length < 32 || /\s/.test(secret)) {
    throw new Error("API_ARCHIVE_PURGE_SECRET is missing or malformed")
  }
  // The new Worker version and its secret can take a moment to reach every
  // edge, so retry briefly before failing the deploy.
  let last = ""
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      })
      await response.body?.cancel()
      if (response.status === 204) {
        log(`Purged archived API pages at ${endpoint.origin}`)
        return
      }
      last = `HTTP ${response.status}`
    } catch (error) {
      last = error instanceof Error ? error.name : "request failed"
    }
    log(`Purge attempt ${attempt}/${attempts} failed: ${last}`)
    if (attempt < attempts) {
      await sleep(delayMs)
    }
  }
  throw new Error(`Archive purge failed after ${attempts} attempts: ${last}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  purgePreviewArchive({
    workerUrl: process.env.PREVIEW_WORKER_URL,
    secret: process.env.API_ARCHIVE_PURGE_SECRET,
  }).catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.message : "Archive purge failed",
    )
    process.exitCode = 1
  })
}
