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

async function fetchChecked(
  baseUrl: string,
  pathname: string,
  options: {
    readonly method?: "GET" | "HEAD"
    readonly status: number
    readonly archiveCache?: string | null | undefined
    readonly body?: "empty" | "non-empty" | undefined
  },
): Promise<{ readonly response: Response; readonly text: string }> {
  const method = options.method ?? "GET"
  const label = `${method} ${pathname}`
  const response = await fetch(`${baseUrl}${pathname}`, { method })
  assert.equal(response.status, options.status, `${label} status`)
  if (options.archiveCache !== undefined) {
    assert.equal(
      response.headers.get("x-archive-cache"),
      options.archiveCache,
      `${label} x-archive-cache`,
    )
  }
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

async function checkMissThenHit(
  baseUrl: string,
  pathname: string,
  channel: string,
  release: string,
) {
  const cold = await fetchChecked(baseUrl, pathname, {
    status: 200,
    archiveCache: "MISS",
    body: "non-empty",
  })
  assertReleasePickerHtml(cold.text, channel, release, pathname)

  const warm = await fetchChecked(baseUrl, pathname, {
    status: 200,
    archiveCache: "HIT",
    body: "non-empty",
  })
  assert.equal(warm.text, cold.text, `GET ${pathname} cached HTML parity`)

  return {
    pathname,
    bytes: new TextEncoder().encode(cold.text).byteLength,
    firstCache: cold.response.headers.get("x-archive-cache"),
    secondCache: warm.response.headers.get("x-archive-cache"),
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
  const revision = process.env.WEBSITE_REVISION ?? `smoke-${Date.now()}`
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
        WEBSITE_REVISION: revision,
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
      await checkMissThenHit(baseUrl, baseArchive, channel, release),
      await checkMissThenHit(
        baseUrl,
        `${baseArchive}/${pkg}`,
        channel,
        release,
      ),
      await checkMissThenHit(
        baseUrl,
        `${baseArchive}/${pkg}/${mod}`,
        channel,
        release,
      ),
    ]

    await fetchChecked(baseUrl, `${baseArchive}/${pkg}/${mod}`, {
      method: "HEAD",
      status: 200,
      archiveCache: "HIT",
      body: "empty",
    })
    await fetchChecked(baseUrl, `${baseArchive}/${pkg}/DoesNotExistInSmoke`, {
      method: "HEAD",
      status: 404,
      body: "empty",
    })

    const fallbackPath = `/docs/${channel}/api/releases/${channel.slice(1)}.0.0-missing/${pkg}/${mod}`
    const { response: fallbackRes } = await fetchChecked(
      baseUrl,
      fallbackPath,
      { status: 404, archiveCache: null },
    )
    await fetchChecked(baseUrl, fallbackPath, {
      method: "HEAD",
      status: 404,
      archiveCache: null,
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
        archiveCache: null,
        body: "non-empty",
      })
      await fetchChecked(baseUrl, legacyPath, {
        method: "HEAD",
        status: 200,
        archiveCache: null,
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
        archiveCache: null,
        body: "non-empty",
      })
      assetChecked = asset
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          baseUrl,
          bucketDir,
          websiteRevision: revision,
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
