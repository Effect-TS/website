/**
 * End-to-end smoke tests: every snapshot command runs through the real CLI,
 * with a fake `gh` and `git` on PATH and the real `tar`. Snapshot.test.ts
 * covers the behavior of each command in process.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { assert, test } from "vite-plus/test"
import { Effect } from "effect"
import {
  generator,
  makeSnapshot,
  outputs,
  published,
  releaseTags,
  repository,
  v3,
  v4,
  websiteRevision,
  writeDataset,
} from "./fixtures/snapshot.ts"

const script = fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const fakeGh = new URL("./fixtures/fake-gh.ts", import.meta.url).href
const execFileAsync = promisify(execFile)

// Each test spawns its own CLI processes, so they run concurrently.
const cliTest = (name, body) => test.concurrent(name, body, 60_000)

async function runWithEnvironment(env, ...arguments_) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [script, "snapshot", ...arguments_],
    { encoding: "utf8", env },
  )
  return stdout
}

const run = (...arguments_) => runWithEnvironment(process.env, ...arguments_)

/** The CLI's combined output when it fails as it should. */
async function failure(promise) {
  const error = await promise.then(
    () => assert.fail("Expected the command to fail"),
    (error) => error,
  )
  assert.notEqual(error.code, 0)
  return error.stdout + error.stderr
}

async function withDirectory(prefix, body) {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  try {
    return await body(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const snapshotId = (revisions) =>
  Effect.runPromise(
    makeSnapshot({}).pipe(
      Effect.flatMap((snapshot) => snapshot.id({ ...revisions, generator })),
      Effect.provide(NodeServices.layer),
    ),
  )

/** A temporary directory with the fake `gh` and `git` on its PATH. */
function releaseTest(name, check) {
  cliTest(name, () =>
    withDirectory("api-reference-release-", async (directory) => {
      const bin = join(directory, "bin")
      const log = join(directory, "gh.log")
      mkdirSync(bin)
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { fakeGh } from ${JSON.stringify(fakeGh)}

const result = fakeGh(process.argv.slice(2), () => readFileSync(0, "utf8"), process.env)
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
process.exitCode = result.exitCode
`,
      )
      chmodSync(join(bin, "gh"), 0o755)
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
test "$1" = "ls-remote" || exit 1
case "$4" in
${Object.entries(releaseTags)
  .map(
    ([tag, revision]) => `  ${tag}) printf '%s\\t%s\\n' '${revision}' "$4";;`,
  )
  .join("\n")}
  *) exit 1;;
esac
`,
        { mode: 0o755 },
      )
      const id = await snapshotId({ v3, v4 })
      const tag = `api-reference-${id}`
      const baseEnvironment = {
        ...process.env,
        GH_LOG: log,
        PATH: `${bin}:${process.env.PATH}`,
      }
      await check({ directory, log, id, tag, baseEnvironment })
    }),
  )
}

function packageAssets(directory, id) {
  const data = join(directory, "api-reference")
  const assets = join(directory, "assets")
  writeDataset(data, "v3", v3)
  writeDataset(data, "v4", v4)
  return run(
    "package",
    "--data",
    data,
    "--output",
    assets,
    "--v3",
    v3,
    "--v4",
    v4,
    "--generator",
    generator,
    "--website-revision",
    websiteRevision,
    "--expected-id",
    id,
  ).then((printed) => ({ assets, printed }))
}

cliTest("creates and validates a deterministic API reference snapshot", () =>
  withDirectory("api-reference-snapshot-", async (directory) => {
    const data = join(directory, "api-reference")
    writeDataset(data, "v3", v3)
    writeDataset(data, "v4", v4)
    const manifest = join(directory, "manifest.json")
    const id = await run("id", "--v3", v3, "--v4", v4, "--generator", generator)

    await run(
      "create",
      "--data",
      data,
      "--output",
      manifest,
      "--v3",
      v3,
      "--v4",
      v4,
      "--generator",
      generator,
      "--website-revision",
      websiteRevision,
    )

    assert.equal(
      await run("validate", "--data", data, "--manifest", manifest),
      id,
    )
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).snapshotId, id)
    assert.equal(
      JSON.parse(readFileSync(manifest, "utf8")).channels.v4.release,
      "4.1.0",
    )

    writeDataset(data, "v4", "e".repeat(40))
    await failure(run("validate", "--data", data, "--manifest", manifest))
  }),
)

cliTest("packages verified API reference snapshot assets", () =>
  withDirectory("api-reference-package-", async (directory) => {
    const id = await snapshotId({ v3, v4 })
    const { assets, printed } = await packageAssets(directory, id)
    assert.equal(printed, id)

    const archive = readFileSync(join(assets, "api-reference.tar.gz"))
    const checksum = createHash("sha256").update(archive).digest("hex")
    assert.equal(
      readFileSync(join(assets, "api-reference.sha256"), "utf8"),
      `${checksum}  api-reference.tar.gz\n`,
    )
    assert.equal(
      JSON.parse(readFileSync(join(assets, "manifest.json"), "utf8"))
        .snapshotId,
      id,
    )
    const { stdout: listing } = await execFileAsync(
      "tar",
      ["-tzf", join(assets, "api-reference.tar.gz")],
      { encoding: "utf8" },
    )
    assert.match(listing, /api-reference\/v3\/manifest\.json/)
  }),
)

cliTest("plans a preparation mode and rejects unknown flags", async () => {
  const preview = outputs(await run("plan", "--mode", "preview"))
  assert.deepInclude(preview, {
    mode: "preview",
    snapshot: "",
    restore: "true",
    generate: "true",
    "v3-ref": "v3",
    "v4-ref": "main",
    compile: "true",
  })
  assert.notProperty(preview, "save-cache")
  assert.match(preview.generator, /^[a-f0-9]{64}$/)
  assert.match(preview.compiler, /^[a-f0-9]{64}$/)
  assert.match(
    await failure(run("plan", "--mode", "preview", "--save-cache", "true")),
    /Unrecognized flag: --save-cache/,
  )
  assert.match(await failure(run("plan", "--mode", "deploy")), /Invalid --mode/)
})

releaseTest(
  "resolves a published snapshot and prepares a manual deployment",
  async ({ baseEnvironment, tag }) => {
    const publishedEnvironment = {
      ...baseEnvironment,
      GH_RELEASE_STATE: published,
    }

    assert.equal(
      await runWithEnvironment(
        publishedEnvironment,
        "resolve",
        "--repository",
        repository,
        "--tag",
        tag,
      ),
      tag,
    )

    assert.match(
      await runWithEnvironment(
        publishedEnvironment,
        "prepare",
        "--event-name",
        "workflow_dispatch",
        "--repository",
        repository,
        "--v3",
        v3,
        "--v4",
        v4,
        "--generator",
        generator,
      ),
      new RegExp(
        `^v3=${v3}\nv4=${v4}\n.*tag=${tag}\npublished=true\nbase=\n$`,
        "s",
      ),
    )
  },
)

releaseTest(
  "replaces a draft and publishes verified snapshot assets",
  async ({ directory, log, id, tag, baseEnvironment }) => {
    const { assets } = await packageAssets(directory, id)

    assert.equal(
      await runWithEnvironment(
        {
          ...baseEnvironment,
          GH_RELEASE_STATE: JSON.stringify({
            isDraft: true,
            isPrerelease: false,
          }),
        },
        "publish",
        "--repository",
        repository,
        "--assets",
        assets,
        "--v3",
        v3,
        "--v4",
        v4,
        "--generator",
        generator,
        "--expected-id",
        id,
      ),
      tag,
    )
    const calls = readFileSync(log, "utf8")
    assert.match(calls, new RegExp(`release delete ${tag}`))
    assert.match(calls, new RegExp(`release create ${tag}`))
    assert.match(calls, new RegExp(`release upload ${tag}`))
    assert.match(calls, new RegExp(`release edit ${tag}`))
  },
)

releaseTest(
  "reads the manifest before restoring and replaces data only after verification",
  async ({ directory, log, id, tag, baseEnvironment }) => {
    const env = {
      ...baseEnvironment,
      GH_ASSETS: (await packageAssets(directory, id)).assets,
      GH_RELEASE_STATE: published,
    }
    const restore = async (target, ...arguments_) =>
      outputs(
        await runWithEnvironment(
          env,
          "restore",
          "--repository",
          repository,
          "--data",
          target,
          ...arguments_,
        ),
      )
    const parent = join(directory, "web", ".data")
    const target = join(parent, "api-reference")
    // A stale snapshot, or a partial cache of one, may be replaced.
    mkdirSync(join(target, "v3"), { recursive: true })
    writeFileSync(join(target, "v3", "stale.json"), "{}")

    // A preview built by another generator falls back without the archive.
    assert.deepEqual(
      await restore(
        target,
        "--tag",
        tag,
        "--require-generator",
        "f".repeat(64),
      ),
      { restored: "false", tag },
    )
    assert.notMatch(readFileSync(log, "utf8"), /api-reference\.tar\.gz/)
    assert.isTrue(existsSync(join(target, "v3", "stale.json")))

    assert.deepEqual(
      await restore(target, "--tag", tag, "--require-generator", generator),
      { restored: "true", tag, generator },
    )
    assert.isFalse(existsSync(join(target, "v3", "stale.json")))
    assert.isTrue(existsSync(join(target, "v4", "manifest.json")))
    assert.deepEqual(readdirSync(parent), ["api-reference"])

    assert.deepEqual(
      outputs(
        await run(
          "describe",
          "--data",
          target,
          "--tag",
          tag,
          "--generator",
          generator,
        ),
      ),
      {
        source: "snapshot",
        tag,
        "snapshot-id": id,
        generator,
        "v3-revision": v3,
        "v4-revision": v4,
        "v3-release": "3.1.0",
        "v4-release": "4.1.0",
        "cache-identity": tag,
      },
    )
  },
)

releaseTest(
  "records the active snapshot and keeps stdout clean when its status fails",
  async ({ directory, id, tag, baseEnvironment }) => {
    const deployments = join(directory, "deployments.json")
    const env = {
      ...baseEnvironment,
      GH_DEPLOYMENTS: deployments,
      GH_RELEASE_STATE: published,
      GH_MANIFESTS: JSON.stringify({
        [tag]: JSON.stringify({
          schemaVersion: 1,
          snapshotId: id,
          generatedAt: "2026-08-21T00:00:00.000Z",
          websiteRevision,
          generator,
          channels: { v3: { revision: v3 }, v4: { revision: v4 } },
        }),
      }),
    }
    const recordActive = (environment) =>
      execFileAsync(
        process.execPath,
        [
          script,
          "snapshot",
          "record-active",
          "--repository",
          repository,
          "--tag",
          tag,
          "--website-revision",
          websiteRevision,
        ],
        { encoding: "utf8", env: environment },
      )

    // A status failure keeps the marker, warns on stderr, and keeps stdout clean.
    const result = await recordActive({ ...env, GH_STATUSES_FAIL: "1" })
    assert.equal(result.stdout, tag)
    assert.match(
      result.stderr,
      /Warning: .*marker 100 .*could not mark it successful/,
    )
    assert.match(result.stderr, /HTTP 502/)
    assert.isFalse(existsSync(deployments + ".statuses"))

    assert.equal(
      await runWithEnvironment(
        env,
        "active",
        "--repository",
        repository,
        "--allow-empty",
      ),
      `tag=${tag}\nsource=marker\nwebsite-revision=${websiteRevision}\n`,
    )
  },
)
