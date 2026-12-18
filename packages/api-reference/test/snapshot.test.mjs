/**
 * End-to-end smoke tests: snapshot CLI commands run through the real CLI,
 * with a fake `gh` and `git` on PATH and the real `tar`. Snapshot.test.ts
 * covers detailed service behavior in process.
 */
import * as ChildProcess from "node:child_process"
import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Url from "node:url"
import * as Util from "node:util"
import { assert, test } from "vite-plus/test"
import {
  generator,
  nextV4,
  outputs,
  published,
  publishedManifest,
  releaseItem,
  releaseTags,
  repository,
  snapshotIdFor,
  v3,
  v4,
  websiteRevision,
  writeDataset,
} from "./fixtures/snapshot.ts"

const script = Url.fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const fakeGh = new URL("./fixtures/fake-gh.ts", import.meta.url).href
const execFileAsync = Util.promisify(ChildProcess.execFile)

const runCli = (env, args) =>
  execFileAsync(process.execPath, [script, "snapshot", ...args], {
    encoding: "utf8",
    env,
  })
const cli = (env, args) => runCli(env, args).then((r) => r.stdout)

async function failure(promise) {
  const error = await promise.then(
    () => assert.fail("Expected the command to fail"),
    (error) => error,
  )
  assert.notEqual(error.code, 0)
  return error.stdout + error.stderr
}

function smokeTest(name, check) {
  test.concurrent(
    name,
    async () => {
      const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "api-reference-cli-"))
      try {
        const bin = Path.join(dir, "bin")
        const log = Path.join(dir, "gh.log")
        Fs.mkdirSync(bin)
        Fs.writeFileSync(
          Path.join(bin, "gh"),
          `#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { fakeGh } from ${JSON.stringify(fakeGh)}

const result = fakeGh(process.argv.slice(2), () => readFileSync(0, "utf8"), process.env)
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
process.exitCode = result.exitCode
`,
          { mode: 0o755 },
        )
        Fs.writeFileSync(
          Path.join(bin, "git"),
          `#!/bin/sh
test "$1" = "ls-remote" || exit 1
case "$4" in
${Object.entries(releaseTags)
  .map(([t, rev]) => `  ${t}) printf '%s\\t%s\\n' '${rev}' "$4";;`)
  .join("\n")}
  *) exit 1;;
esac
`,
          { mode: 0o755 },
        )
        const id = snapshotIdFor(v3, v4)
        const tag = `api-reference-${id}`
        const baseEnv = {
          ...process.env,
          GH_LOG: log,
          PATH: `${bin}:${process.env.PATH}`,
        }
        await check({ dir, log, id, tag, baseEnv })
      } finally {
        Fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    60_000,
  )
}

smokeTest(
  "runs prepare, package, publish and restore end to end through the CLI",
  async ({ dir, id, tag, baseEnv }) => {
    const rev = ["--v3", v3, "--v4", v4, "--generator", generator]
    const repo = ["--repository", repository]

    const prepared = await cli({ ...baseEnv, GH_RELEASES: "[]" }, [
      "prepare",
      "--event-name",
      "workflow_dispatch",
      ...repo,
      ...rev,
    ])
    assert.deepEqual(outputs(prepared), {
      v3,
      v4,
      generator,
      id,
      tag,
      published: "false",
      base: "",
      "active-source": "none",
    })

    // Bootstrap refusal surfaces with a non-zero exit code.
    const latestEnv = {
      ...baseEnv,
      GH_RELEASE_STATES: JSON.stringify({ [tag]: published }),
      GH_RELEASES: JSON.stringify([releaseItem(tag, "2026-08-21T00:00:00Z")]),
    }
    assert.match(
      await failure(
        cli(latestEnv, [
          "prepare",
          "--event-name",
          "workflow_dispatch",
          ...repo,
          "--v3",
          v3,
          "--v4",
          nextV4,
          "--generator",
          generator,
        ]),
      ),
      /Run Production Deployment on main once/,
    )

    const data = Path.join(dir, "api-reference")
    const assets = Path.join(dir, "assets")
    writeDataset(data, "v3", v3)
    writeDataset(data, "v4", v4)

    assert.equal(
      await cli(baseEnv, [
        "package",
        "--data",
        data,
        "--output",
        assets,
        "--website-revision",
        websiteRevision,
        "--expected-id",
        id,
        ...rev,
      ]),
      id,
    )
    assert.equal(
      await cli(baseEnv, [
        "publish",
        ...repo,
        "--assets",
        assets,
        "--expected-id",
        id,
        ...rev,
      ]),
      tag,
    )

    const restoreEnv = {
      ...baseEnv,
      GH_ASSETS: assets,
      GH_RELEASE_STATE: published,
      GH_DEPLOYMENTS_FAIL: "1",
    }
    const target = Path.join(dir, "restored", "api-reference")
    const restore = ["restore", ...repo, "--data", target, "--tag", tag]
    assert.deepEqual(
      outputs(
        await cli(restoreEnv, [
          ...restore,
          "--require-generator",
          "f".repeat(64),
        ]),
      ),
      { restored: "false", tag },
    )
    assert.deepEqual(
      outputs(
        await cli(restoreEnv, [...restore, "--require-generator", generator]),
      ),
      { restored: "true", tag },
    )
    assert.isTrue(Fs.existsSync(Path.join(target, "v4", "manifest.json")))
  },
)

smokeTest(
  "records and reads the active snapshot while keeping stdout clean on status failure",
  async ({ dir, log, id, tag, baseEnv }) => {
    const deployments = Path.join(dir, "deployments.json")
    const env = {
      ...baseEnv,
      GH_DEPLOYMENTS: deployments,
      GH_RELEASE_STATE: published,
      GH_MANIFESTS: JSON.stringify({ [tag]: publishedManifest(id, v3) }),
    }
    const recorded = await runCli({ ...env, GH_STATUSES_FAIL: "1" }, [
      "record-active",
      "--repository",
      repository,
      "--tag",
      tag,
      "--website-revision",
      websiteRevision,
    ])
    assert.equal(recorded.stdout, tag)
    assert.match(
      recorded.stderr,
      /Warning: .*marker 100 .*could not mark it successful/,
    )
    assert.match(recorded.stderr, /HTTP 502/)
    assert.notMatch(Fs.readFileSync(log, "utf8"), /deployments\?/)

    assert.equal(
      await cli(env, ["active", "--repository", repository, "--allow-empty"]),
      `tag=${tag}\nsource=marker\nwebsite-revision=${websiteRevision}\n`,
    )
  },
)

smokeTest(
  "prints the releases a recorded snapshot replaced",
  async ({ dir, id, tag, baseEnv }) => {
    const nextId = snapshotIdFor(v3, nextV4)
    const nextTag = `api-reference-${nextId}`
    const env = {
      ...baseEnv,
      GH_DEPLOYMENTS: Path.join(dir, "deployments.json"),
      GH_RELEASE_STATE: published,
      GH_MANIFESTS: JSON.stringify({
        [tag]: publishedManifest(id, v3, {
          releases: { v3: "3.1.0", v4: "4.1.0" },
        }),
        [nextTag]: publishedManifest(nextId, v3, {
          v4: nextV4,
          releases: { v3: "3.1.0", v4: "4.2.0" },
        }),
      }),
    }
    const repo = ["--repository", repository]
    for (const t of [tag, nextTag]) {
      await cli(env, [
        "record-active",
        ...repo,
        "--tag",
        t,
        "--website-revision",
        websiteRevision,
      ])
    }
    // Publish passes every flag, empty when the event has no channel.
    const targets = (
      t,
      eventName,
      eventChannel,
      productionResult,
      revision = websiteRevision,
    ) =>
      cli(env, [
        "archive-targets",
        ...repo,
        "--tag",
        t,
        "--website-revision",
        revision,
        "--event-name",
        eventName,
        "--event-channel",
        eventChannel,
        "--production-result",
        productionResult,
      ])
    assert.equal(
      await targets(nextTag, "repository_dispatch", "v4", "success"),
      `recorded=true\nprevious=${tag}\nv3=\nv4=4.1.0\n`,
    )
    assert.equal(
      await targets(nextTag, "repository_dispatch", "v3", "success"),
      `recorded=true\nprevious=${tag}\nv3=\nv4=\n`,
    )
    assert.equal(
      await targets(nextTag, "workflow_dispatch", "", "failure"),
      `recorded=true\nprevious=${tag}\nv3=\nv4=4.1.0\n`,
    )
    // A failed production call that never recorded its snapshot at its
    // revision archives nothing.
    assert.equal(
      await targets(
        nextTag,
        "workflow_dispatch",
        "",
        "failure",
        "e".repeat(40),
      ),
      `recorded=false\nprevious=\nv3=\nv4=\n`,
    )
    assert.match(
      await failure(targets(tag, "workflow_dispatch", "", "success")),
      /active marker does not name/,
    )
  },
)
