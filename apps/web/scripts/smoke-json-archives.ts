#!/usr/bin/env node

import * as assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Net from "node:net"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Url from "node:url"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"

const repoRoot = Url.fileURLToPath(new URL("../../..", import.meta.url))
// Short browser TTL, one-day edge lifetime. Rendered HTML is never stored in R2.
const PUBLIC_ARCHIVE_CACHE =
  "public, max-age=60, s-maxage=86400, must-revalidate"
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const exists = (filePath: string) =>
  Fs.access(filePath).then(
    () => true,
    () => false,
  )

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = Net.createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") {
        server.close()
        reject(new Error("Failed to allocate local port"))
        return
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
}

async function waitForServer(
  baseUrl: string,
  probePath: string,
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let exited: string | undefined
  child.once("exit", (code, signal) => {
    exited = `code=${String(code)} signal=${String(signal)}`
  })
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      throw new Error(`Astro dev exited before becoming ready (${exited})`)
    }
    try {
      const response = await fetch(`${baseUrl}${probePath}`)
      if (response.status < 500) {
        return
      }
    } catch {
      // Server still starting.
    }
    await delay(250)
  }
  throw new Error(`Timed out waiting for Astro dev at ${baseUrl}`)
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as { code?: unknown }).code === "EPERM"
  }
}

function signalProcessGroup(
  child: ChildProcess,
  pid: number,
  signal: NodeJS.Signals,
): void {
  try {
    process.kill(-pid, signal)
  } catch {
    child.kill(signal)
  }
}

async function waitForProcessGroupExit(
  child: ChildProcess,
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (
      (child.exitCode !== null || child.signalCode !== null) &&
      !isProcessGroupAlive(pid)
    ) {
      return true
    }
    await delay(100)
  }
  return (
    (child.exitCode !== null || child.signalCode !== null) &&
    !isProcessGroupAlive(pid)
  )
}

function assertReleasePickerHtml(
  html: string,
  channel: string,
  release: string,
  pathname: string,
): void {
  for (const needle of [
    "data-api-releases",
    `data-channel="/docs/${channel}/api"`,
    `data-version="${channel}"`,
    `data-release="${release}"`,
  ]) {
    assert.ok(html.includes(needle), `GET ${pathname} missing ${needle}`)
  }
}

interface TimingMetric {
  readonly dur?: number | undefined
  readonly desc?: string | undefined
}

/** Parse `Server-Timing` into metrics with their `dur` (ms) and `desc`. */
function serverTiming(response: Response): ReadonlyMap<string, TimingMetric> {
  const metrics = new Map<string, TimingMetric>()
  for (const metric of (response.headers.get("server-timing") ?? "").split(
    ",",
  )) {
    const [rawName, ...params] = metric.split(";")
    const name = rawName?.trim() ?? ""
    if (name.length === 0) {
      continue
    }
    const values = new Map(
      params.map((param) => {
        const [key = "", value = ""] = param.trim().split("=")
        return [key, value.replace(/^"(.*)"$/, "$1")] as const
      }),
    )
    const dur = values.get("dur")
    metrics.set(name, {
      dur: dur === undefined ? undefined : Number(dur),
      desc: values.get("desc"),
    })
  }
  return metrics
}

async function fetchChecked(
  baseUrl: string,
  pathname: string,
  options: {
    readonly method?: "GET" | "HEAD"
    readonly status: number
    readonly body?: "empty" | "non-empty" | undefined
  },
): Promise<{ readonly response: Response; readonly text: string }> {
  const method = options.method ?? "GET"
  const label = `${method} ${pathname}`
  const response = await fetch(`${baseUrl}${pathname}`, { method })
  assert.equal(response.status, options.status, `${label} status`)
  // The R2 HTML cache and its diagnostic header are gone.
  assert.equal(
    response.headers.get("x-archive-cache"),
    null,
    `${label} unexpected x-archive-cache`,
  )
  const text = await response.text()
  if (options.body === "empty") {
    assert.equal(text.length, 0, `${label} expected empty body`)
  } else if (options.body === "non-empty") {
    assert.ok(text.length > 0, `${label} expected non-empty body`)
  }
  return { response, text }
}

async function readLegacyCatalogReleases(
  bucketDir: string,
  channel: string,
): Promise<Record<string, string>> {
  try {
    const raw = await Fs.readFile(
      Path.join(bucketDir, "catalog", `${channel}.json`),
      "utf8",
    )
    const parsed = JSON.parse(raw) as {
      readonly releases?: Record<string, string>
    }
    return parsed.releases ?? {}
  } catch {
    return {}
  }
}

async function findFirstAsset(bucketDir: string): Promise<string | undefined> {
  try {
    const entries = await Fs.readdir(Path.join(bucketDir, "api-assets"), {
      withFileTypes: true,
    })
    return entries.find((entry) => entry.isFile())?.name
  } catch {
    return undefined
  }
}

async function listBucketEntries(
  bucketDir: string,
): Promise<ReadonlyArray<string>> {
  const entries = await Fs.readdir(bucketDir, { recursive: true })
  return entries.map((entry) => entry.split(Path.sep).join("/")).sort()
}

/** A streamed public render: edge-cacheable headers and per-phase Server-Timing. */
async function getArchivePage(
  baseUrl: string,
  pathname: string,
  isModule: boolean,
) {
  const label = `GET ${pathname}`
  const page = await fetchChecked(baseUrl, pathname, {
    status: 200,
    body: "non-empty",
  })
  const headers = page.response.headers
  assert.equal(
    headers.get("cache-control"),
    PUBLIC_ARCHIVE_CACHE,
    `${label} cache-control`,
  )
  assert.ok(
    (headers.get("content-type") ?? "").includes("text/html"),
    `${label} expected text/html content-type`,
  )
  const timing = serverTiming(page.response)
  const required = [
    "pointer",
    "index",
    ...(isModule ? ["module"] : []),
    "astro",
  ]
  for (const name of required) {
    assert.ok(
      timing.has(name),
      `${label} Server-Timing missing ${name}: ${headers.get("server-timing")}`,
    )
  }
  if (!isModule) {
    assert.ok(!timing.has("module"), `${label} read a module document`)
  }
  return { text: page.text, timing, cacheTag: headers.get("cache-tag") }
}

/**
 * Two GETs render twice (nothing is cached in R2) and must produce the same
 * HTML. The dev server is one isolate, so the second reuses its memoized
 * verified dataset.
 */
async function checkRepeatRender(
  baseUrl: string,
  pathname: string,
  channel: string,
  release: string,
  isModule: boolean,
) {
  const first = await getArchivePage(baseUrl, pathname, isModule)
  assert.equal(first.cacheTag, `api-archive,api-archive-${channel}-${release}`)
  assertReleasePickerHtml(first.text, channel, release, pathname)
  const second = await getArchivePage(baseUrl, pathname, isModule)
  // Astro dev adds per-render timings to hydrated islands.
  const stableHtml = (html: string) =>
    html.replace(/ server-render-time="[\d.]+"(?=[ >])/g, "")
  assert.ok(
    stableHtml(second.text) === stableHtml(first.text),
    `GET ${pathname} repeat render parity`,
  )
  assert.equal(
    second.timing.get("index")?.desc,
    "memory",
    `GET ${pathname} did not reuse the memoized dataset`,
  )

  const head = await fetchChecked(baseUrl, pathname, {
    method: "HEAD",
    status: 200,
    body: "empty",
  })
  assert.equal(
    head.response.headers.get("cache-control"),
    PUBLIC_ARCHIVE_CACHE,
    `HEAD ${pathname} cache-control`,
  )
  const headTiming = serverTiming(head.response)
  assert.ok(
    headTiming.has("pointer") && headTiming.has("index"),
    `HEAD ${pathname} Server-Timing missing pointer or index`,
  )
  assert.ok(
    !headTiming.has("astro") && !headTiming.has("module"),
    `HEAD ${pathname} read the module or rendered with Astro`,
  )

  return {
    pathname,
    bytes: new TextEncoder().encode(first.text).byteLength,
    serverTiming: [first.timing, second.timing].map((timing) =>
      Object.fromEntries(timing),
    ),
  }
}

async function main(): Promise<void> {
  const tmpDir = process.env.TMPDIR ?? Os.tmpdir()
  const bucketDir = Path.resolve(
    process.env.API_REFERENCE_LOCAL_BUCKET ?? Path.join(tmpDir, "json420"),
  )
  const channel = process.env.API_REFERENCE_CHANNEL ?? "v4"
  const release = process.env.API_REFERENCE_RELEASE ?? "4.2.0"
  const pkg = process.env.API_REFERENCE_SMOKE_PACKAGE ?? "effect"
  const mod = process.env.API_REFERENCE_SMOKE_MODULE ?? "Array"
  const port = process.env.PORT
    ? Number.parseInt(process.env.PORT, 10)
    : await findFreePort()

  const pointerFile = Path.join(
    bucketDir,
    "archive",
    "v1",
    channel,
    `${release}.json`,
  )
  assert.ok(
    await exists(pointerFile),
    `Missing exported JSON archive pointer at ${pointerFile}. Export a release into ${bucketDir} first.`,
  )

  const bucketBefore = await listBucketEntries(bucketDir)

  const baseUrl = `http://127.0.0.1:${port}`
  const logs: Array<string> = []
  const child = spawn(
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
      cwd: repoRoot,
      detached: true,
      env: {
        ...process.env,
        TMPDIR: tmpDir,
        API_REFERENCE_REMOTE: "true",
        API_REFERENCE_JSON_ARCHIVES: "true",
        API_REFERENCE_LOCAL_BUCKET: bucketDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )

  const collect = (chunk: Buffer) => logs.push(chunk.toString("utf8"))
  child.stdout?.on("data", collect)
  child.stderr?.on("data", collect)

  let stopPromise: Promise<void> | undefined
  const stop = (): Promise<void> =>
    (stopPromise ??= (async () => {
      const pid = child.pid
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (pid === undefined) {
        return
      }
      signalProcessGroup(child, pid, "SIGTERM")
      if (!(await waitForProcessGroupExit(child, pid, 5_000))) {
        signalProcessGroup(child, pid, "SIGKILL")
        if (!(await waitForProcessGroupExit(child, pid, 2_000))) {
          throw new Error(`Dev server process group ${pid} failed to exit`)
        }
      }
    })())

  const onSignal = (signal: NodeJS.Signals) => {
    void stop().finally(() => {
      process.exit(signal === "SIGINT" ? 130 : 143)
    })
  }
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)

  try {
    const releasesPath = `/docs/${channel}/api/releases.json`
    await waitForServer(baseUrl, releasesPath, child, 60_000)

    const { response: releasesRes, text: releasesBody } = await fetchChecked(
      baseUrl,
      releasesPath,
      { status: 200, body: "non-empty" },
    )
    assert.ok(
      (releasesRes.headers.get("content-type") ?? "").includes(
        "application/json",
      ),
      `GET ${releasesPath} expected application/json content-type`,
    )
    const releasesJson: unknown = JSON.parse(releasesBody)
    assert.ok(
      Array.isArray(releasesJson),
      `GET ${releasesPath} did not return a JSON array`,
    )
    const releases = releasesJson.filter((value): value is string =>
      ReleaseVersion.belongsTo(channel, value),
    )
    assert.equal(
      releases.length,
      releasesJson.length,
      `GET ${releasesPath} returned invalid release entry for ${channel}: ${releasesBody}`,
    )
    assert.equal(
      new Set(releases).size,
      releases.length,
      `GET ${releasesPath} contains duplicate releases`,
    )
    assert.deepEqual(
      releases,
      [...releases].sort(ReleaseVersion.newestFirst),
      `GET ${releasesPath} sorted newest-first`,
    )
    assert.ok(
      releases.includes(release),
      `GET ${releasesPath} missing published JSON release ${release}: ${releasesBody}`,
    )

    const legacyCatalogReleases = await readLegacyCatalogReleases(
      bucketDir,
      channel,
    )
    for (const legacyRelease of Object.keys(legacyCatalogReleases)) {
      if (ReleaseVersion.belongsTo(channel, legacyRelease)) {
        assert.ok(
          releases.includes(legacyRelease),
          `GET ${releasesPath} missing legacy catalog release ${legacyRelease}: ${releasesBody}`,
        )
      }
    }

    await fetchChecked(baseUrl, releasesPath, {
      method: "HEAD",
      status: 200,
      body: "empty",
    })

    const baseArchive = `/docs/${channel}/api/releases/${release}`
    const pages = [
      await checkRepeatRender(baseUrl, baseArchive, channel, release, false),
      await checkRepeatRender(
        baseUrl,
        `${baseArchive}/${pkg}`,
        channel,
        release,
        false,
      ),
      await checkRepeatRender(
        baseUrl,
        `${baseArchive}/${pkg}/${mod}`,
        channel,
        release,
        true,
      ),
    ]

    await fetchChecked(baseUrl, `${baseArchive}/${pkg}/DoesNotExistInSmoke`, {
      method: "HEAD",
      status: 404,
      body: "empty",
    })

    const fallbackPath = `/docs/${channel}/api/releases/${channel.slice(1)}.0.0-missing/${pkg}/${mod}`
    const { response: fallbackRes } = await fetchChecked(
      baseUrl,
      fallbackPath,
      { status: 404 },
    )
    await fetchChecked(baseUrl, fallbackPath, {
      method: "HEAD",
      status: 404,
      body: "empty",
    })

    let legacyFallbackChecked: string | null = null
    for (const [legacyRelease, renderId] of Object.entries(
      legacyCatalogReleases,
    )) {
      if (!ReleaseVersion.belongsTo(channel, legacyRelease)) {
        continue
      }
      const hasJsonPointer = await exists(
        Path.join(bucketDir, "archive", "v1", channel, `${legacyRelease}.json`),
      )
      const hasLegacyHtml = await exists(
        Path.join(
          bucketDir,
          "renders",
          renderId,
          "docs",
          channel,
          "api",
          "releases",
          legacyRelease,
          "index.html",
        ),
      )
      if (hasJsonPointer || !hasLegacyHtml) {
        continue
      }
      const legacyPath = `/docs/${channel}/api/releases/${legacyRelease}`
      await fetchChecked(baseUrl, legacyPath, {
        status: 200,
        body: "non-empty",
      })
      await fetchChecked(baseUrl, legacyPath, {
        method: "HEAD",
        status: 200,
        body: "empty",
      })
      legacyFallbackChecked = legacyRelease
      break
    }

    const asset = await findFirstAsset(bucketDir)
    let assetChecked: string | null = null
    if (asset) {
      await fetchChecked(baseUrl, `/api-assets/${asset}`, {
        status: 200,
        body: "non-empty",
      })
      assetChecked = asset
    }

    // The Worker only reads R2; serving pages must not add or remove objects.
    assert.deepEqual(
      await listBucketEntries(bucketDir),
      bucketBefore,
      `Serving changed the local bucket at ${bucketDir}`,
    )

    console.log(
      JSON.stringify(
        {
          ok: true,
          baseUrl,
          bucketDir,
          bucketEntries: bucketBefore.length,
          releases,
          pages,
          fallbackStatus: fallbackRes.status,
          legacyFallbackChecked,
          assetChecked,
        },
        null,
        2,
      ),
    )
  } catch (error) {
    console.error(logs.join(""))
    throw error
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    await stop()
  }
}

await main()
