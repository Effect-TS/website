import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, test } from "vite-plus/test"

const script = fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const v3 = "a".repeat(40)
const v4 = "b".repeat(40)
const generator = "c".repeat(40)
const websiteRevision = "d".repeat(40)

test("creates and validates a deterministic API reference snapshot", () => {
  const directory = mkdtempSync(join(tmpdir(), "api-reference-snapshot-"))
  try {
    const data = join(directory, "api-reference")
    writeDataset(data, "v3", v3)
    writeDataset(data, "v4", v4)
    const manifest = join(directory, "manifest.json")
    const id = run("id", "--v3", v3, "--v4", v4, "--generator", generator)

    run(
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

    assert.equal(run("validate", "--data", data, "--manifest", manifest), id)
    assert.equal(JSON.parse(readFileSync(manifest, "utf8")).snapshotId, id)
    assert.equal(
      JSON.parse(readFileSync(manifest, "utf8")).channels.v4.release,
      "4.1.0",
    )

    writeDataset(data, "v4", "e".repeat(40))
    assert.throws(() => run("validate", "--data", data, "--manifest", manifest))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("rejects symbolic links in snapshots before packaging", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-reference-link-"))
  try {
    const data = join(dir, "api-reference")
    writeDataset(data, "v3", v3)
    writeDataset(data, "v4", v4)
    symlinkSync("manifest.json", join(data, "v4", "module.json"))
    const failure = assert.throws(() =>
      run(
        "create",
        "--data",
        data,
        "--output",
        join(dir, "manifest.json"),
        "--v3",
        v3,
        "--v4",
        v4,
        "--generator",
        generator,
        "--website-revision",
        websiteRevision,
      ),
    )
    assert.match(failure.stdout + failure.stderr, /SymbolicLink/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("packages verified API reference snapshot assets", () => {
  const directory = mkdtempSync(join(tmpdir(), "api-reference-package-"))
  try {
    const data = join(directory, "api-reference")
    const assets = join(directory, "assets")
    writeDataset(data, "v3", v3)
    writeDataset(data, "v4", v4)
    const id = run("id", "--v3", v3, "--v4", v4, "--generator", generator)

    assert.equal(
      run(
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
      ),
      id,
    )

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
    assert.match(
      execFileSync("tar", ["-tzf", join(assets, "api-reference.tar.gz")], {
        encoding: "utf8",
      }),
      /api-reference\/v3\/manifest\.json/,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

function releaseTest(name, check) {
  test(name, () => {
    const directory = mkdtempSync(join(tmpdir(), "api-reference-release-"))
    try {
      const bin = join(directory, "bin")
      const log = join(directory, "gh.log")
      mkdirSync(bin)
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs"

const arguments_ = process.argv.slice(2)
appendFileSync(process.env.GH_LOG, arguments_.join(" ") + "\\n")
if (arguments_[0] === "repo" && arguments_[1] === "view") {
  process.stdout.write('{"nameWithOwner":"effect-ts/website"}')
} else if (arguments_[0] === "api" && arguments_[1].includes("/compare/")) {
 process.stdout.write(process.env.GH_COMPARISON??"ahead")
} else if (arguments_[0] === "api") {
  process.stdout.write(process.env.GH_RELEASES ?? "[]")
} else if (arguments_[0] === "release" && arguments_[1] === "view") {
  if (process.env.GH_RELEASE_STATE === undefined) {
    console.error("release not found")
    process.exit(1)
  }
  process.stdout.write(process.env.GH_RELEASE_STATE)
} else if (arguments_[0] === "release" && arguments_[1] === "download") {
  const directory = arguments_[arguments_.indexOf("--dir") + 1]
  writeFileSync(directory + "/manifest.json", process.env.GH_MANIFEST)
}
`,
      )
      chmodSync(join(bin, "gh"), 0o755)

      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
test "$1" = "ls-remote" || exit 1
case "$4" in
  refs/tags/effect@3.1.0) printf '%s\\t%s\\n' '${v3}' "$4";;
  refs/tags/effect@4.1.0) printf '%s\\t%s\\n' '${v4}' "$4";;
  *) exit 1;;
esac
`,
        { mode: 0o755 },
      )
      const id = run("id", "--v3", v3, "--v4", v4, "--generator", generator)
      const tag = `api-reference-${id}`
      const baseEnvironment = {
        ...process.env,
        GH_LOG: log,
        PATH: `${bin}:${process.env.PATH}`,
      }
      check({ directory, log, id, tag, baseEnvironment })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
}

releaseTest(
  "resolves a published snapshot and prepares a manual deployment",
  ({ baseEnvironment, tag }) => {
    const publishedEnvironment = {
      ...baseEnvironment,
      GH_RELEASE_STATE: JSON.stringify({
        isDraft: false,
        isPrerelease: false,
      }),
    }

    assert.equal(
      runWithEnvironment(
        publishedEnvironment,
        "resolve",
        "--repository",
        "effect-ts/website",
        "--tag",
        tag,
      ),
      tag,
    )

    assert.match(
      runWithEnvironment(
        publishedEnvironment,
        "prepare",
        "--event-name",
        "workflow_dispatch",
        "--repository",
        "effect-ts/website",
        "--v3",
        v3,
        "--v4",
        v4,
        "--generator",
        generator,
      ),
      new RegExp(`tag=${tag}\\npublished=true`),
    )
  },
)

releaseTest(
  "advances only the dispatched channel and rejects stale revisions",
  ({ id: previousId, tag: previousTag, baseEnvironment }) => {
    const nextV3 = "e".repeat(40)
    const dispatchWith = (comparison) =>
      runWithEnvironment(
        {
          ...baseEnvironment,
          GH_COMPARISON: comparison,
          GH_MANIFEST: JSON.stringify({
            schemaVersion: 1,
            snapshotId: previousId,
            generatedAt: "2026-08-21T00:00:00.000Z",
            websiteRevision,
            generator,
            channels: { v3: { revision: v3 }, v4: { revision: v4 } },
          }),
          GH_RELEASES: JSON.stringify([
            {
              draft: false,
              prerelease: false,
              published_at: "2026-08-21T00:00:00Z",
              tag_name: previousTag,
            },
          ]),
        },
        "prepare",
        "--event-name",
        "repository_dispatch",
        "--event-repository",
        "Effect-TS/effect",
        "--event-channel",
        "v3",
        "--event-revision",
        nextV3,
        "--repository",
        "effect-ts/website",
        "--v3",
        "",
        "--v4",
        "",
        "--generator",
        generator,
      )
    const dispatch = dispatchWith("ahead")
    const stale = assert.throws(() => dispatchWith("behind"))
    assert.match(stale.stdout + stale.stderr, /Refusing to move v3/)
    assert.match(dispatch, new RegExp(`v3=${nextV3}\\nv4=${v4}`))
    assert.match(dispatch, /published=false/)
  },
)

releaseTest(
  "replaces a draft and publishes verified snapshot assets",
  ({ directory, log, id, tag, baseEnvironment }) => {
    const data = join(directory, "api-reference")
    const assets = join(directory, "assets")
    writeDataset(data, "v3", v3)
    writeDataset(data, "v4", v4)
    run(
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
    )

    assert.equal(
      runWithEnvironment(
        {
          ...baseEnvironment,
          GH_RELEASE_STATE: JSON.stringify({
            isDraft: true,
            isPrerelease: false,
          }),
        },
        "publish",
        "--repository",
        "effect-ts/website",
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

function writeDataset(directory, channel, revision) {
  const channelDirectory = join(directory, channel)
  mkdirSync(channelDirectory, { recursive: true })
  writeFileSync(
    join(channelDirectory, "manifest.json"),
    JSON.stringify({
      datasetSchemaVersion: 1,
      channel,
      revision,
      typedocSchemaVersion: "2.0",
      typedocVersion: "0.28.20",
      packages: [
        {
          name: "effect",
          version: channel.slice(1) + ".1.0",
          manifest: "effect/manifest.json",
        },
      ],
    }),
  )
}

function run(...arguments_) {
  return runWithEnvironment(process.env, ...arguments_)
}

function runWithEnvironment(env, ...arguments_) {
  return execFileSync(process.execPath, [script, "snapshot", ...arguments_], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
}
