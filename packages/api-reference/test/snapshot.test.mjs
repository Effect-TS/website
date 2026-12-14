import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, test } from "vite-plus/test"
import { Effect } from "effect"
import { formatOutputs } from "../src/Snapshot.ts"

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
  test(
    name,
    () => {
      const directory = mkdtempSync(join(tmpdir(), "api-reference-release-"))
      try {
        const bin = join(directory, "bin")
        const log = join(directory, "gh.log")
        mkdirSync(bin)
        writeFileSync(
          join(bin, "gh"),
          `#!/usr/bin/env node
import { appendFileSync, copyFileSync, writeFileSync } from "node:fs"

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
  if (process.env.GH_ASSETS === undefined) {
    writeFileSync(directory + "/manifest.json", process.env.GH_MANIFEST)
  } else {
    arguments_.forEach((argument, index) => {
      if (arguments_[index - 1] === "--pattern") {
        copyFileSync(process.env.GH_ASSETS + "/" + argument, directory + "/" + argument)
      }
    })
  }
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
    },
    60_000,
  )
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

const published = JSON.stringify({ isDraft: false, isPrerelease: false })

function packageAssets(directory, id) {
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
  return assets
}

function restore(env, target, ...arguments_) {
  return outputs(
    runWithEnvironment(
      env,
      "restore",
      "--repository",
      "effect-ts/website",
      "--data",
      target,
      ...arguments_,
    ),
  )
}

releaseTest(
  "reads the manifest before restoring and replaces data only after verification",
  ({ directory, log, id, tag, baseEnvironment }) => {
    const env = {
      ...baseEnvironment,
      GH_ASSETS: packageAssets(directory, id),
      GH_RELEASE_STATE: published,
    }
    const parent = join(directory, "web", ".data")
    const target = join(parent, "api-reference")
    // A stale snapshot, or a partial cache of one, may be replaced.
    mkdirSync(join(target, "v3"), { recursive: true })
    writeFileSync(join(target, "v3", "stale.json"), "{}")

    // A preview built by another generator falls back without the archive.
    assert.deepEqual(
      restore(env, target, "--tag", tag, "--require-generator", "f".repeat(64)),
      { restored: "false", tag },
    )
    assert.notMatch(readFileSync(log, "utf8"), /api-reference\.tar\.gz/)
    assert.isTrue(existsSync(join(target, "v3", "stale.json")))

    assert.deepEqual(
      restore(env, target, "--tag", tag, "--require-generator", generator),
      { restored: "true", tag, generator },
    )
    assert.isFalse(existsSync(join(target, "v3", "stale.json")))
    assert.isTrue(existsSync(join(target, "v4", "manifest.json")))
    assert.deepEqual(readdirSync(parent), ["api-reference"])

    assert.deepEqual(
      outputs(
        run(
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
  "rejects tampered, mislabeled and unpublished snapshots without touching data",
  ({ directory, id, tag, baseEnvironment }) => {
    const assets = packageAssets(directory, id)
    const target = join(directory, "web", "api-reference")
    const env = {
      ...baseEnvironment,
      GH_ASSETS: assets,
      GH_RELEASE_STATE: published,
    }
    restore(env, target, "--tag", tag)
    const expectFailure = (pattern, environment, ...arguments_) => {
      const failure = assert.throws(() =>
        restore(environment, target, ...arguments_),
      )
      assert.match(failure.stdout + failure.stderr, pattern)
      assert.isTrue(existsSync(join(target, "v3", "manifest.json")))
    }

    const tampered = join(directory, "tampered")
    cpSync(assets, tampered, { recursive: true })
    appendFileSync(join(tampered, "api-reference.tar.gz"), "x")
    expectFailure(
      /checksum mismatch/,
      { ...env, GH_ASSETS: tampered },
      "--tag",
      tag,
    )
    expectFailure(
      /does not match its release tag/,
      env,
      "--tag",
      "api-reference-" + "0".repeat(64),
    )
    expectFailure(
      /published, non-prerelease/,
      {
        ...env,
        GH_RELEASE_STATE: JSON.stringify({
          isDraft: false,
          isPrerelease: true,
        }),
      },
      "--tag",
      tag,
    )
    expectFailure(/Invalid --tag/, env, "--tag", "latest")
    expectFailure(
      /require-generator/,
      env,
      "--tag",
      tag,
      "--require-generator",
      "main",
    )
  },
)

releaseTest(
  "refuses to replace unrelated directories or the working directory",
  ({ directory, id, tag, baseEnvironment }) => {
    const env = {
      ...baseEnvironment,
      GH_ASSETS: packageAssets(directory, id),
      GH_RELEASE_STATE: published,
    }
    const unrelated = join(directory, "project")
    mkdirSync(join(unrelated, "v4"), { recursive: true })
    writeFileSync(join(unrelated, "package.json"), "{}")
    for (const [target, pattern] of [
      [unrelated, /unexpected entries package\.json/],
      [".", /contains the working directory/],
      [dirname(process.cwd()), /contains the working directory/],
    ]) {
      const failure = assert.throws(() => restore(env, target, "--tag", tag))
      assert.match(failure.stdout + failure.stderr, pattern)
    }
    assert.deepEqual(readdirSync(unrelated).sort(), ["package.json", "v4"])
    assert.deepEqual(readdirSync(join(unrelated, "v4")), [])
    assert.deepEqual(readdirSync(directory).sort(), [
      "api-reference",
      "assets",
      "bin",
      "gh.log",
      "project",
    ])
  },
)

test("refuses outputs that span lines", async () => {
  const format = (outputs) => Effect.runPromise(formatOutputs(outputs))
  assert.equal(
    await format({ release: "4.1.0", published: false, tag: undefined }),
    "release=4.1.0\npublished=false\ntag=\n",
  )
  for (const release of ["4.1.0\ninjected=true", "4.1.0\rinjected=true"]) {
    const failure = await Effect.runPromise(
      Effect.flip(formatOutputs({ "v4-release": release })),
    )
    assert.match(failure.message, /v4-release must be a single line/)
  }
})

test("identifies generated data against the checked-out revisions", () => {
  const directory = mkdtempSync(join(tmpdir(), "api-reference-describe-"))
  try {
    const data = join(directory, "api-reference")
    writeDataset(data, "v3", v3)
    writeDataset(data, "v4", v4)
    const id = run("id", "--v3", v3, "--v4", v4, "--generator", generator)
    const describe = (...arguments_) =>
      outputs(
        run(
          "describe",
          "--data",
          data,
          "--generator",
          generator,
          ...arguments_,
        ),
      )

    assert.deepInclude(describe("--v3", v3, "--v4", v4), {
      source: "generated",
      tag: "",
      "snapshot-id": id,
      "cache-identity": "generated",
    })
    for (const [pattern, ...arguments_] of [
      [/revision mismatch for v4/, "--v3", v3, "--v4", "e".repeat(40)],
      [/both --v3 and --v4/, "--v3", v3],
      [/Invalid --v3/, "--v3", "v3", "--v4", v4],
      [/does not match snapshot/, "--tag", "api-reference-" + "0".repeat(64)],
    ]) {
      const failure = assert.throws(() => describe(...arguments_))
      assert.match(failure.stdout + failure.stderr, pattern)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("plans each preparation mode from explicit inputs", () => {
  const tag = "api-reference-" + "a".repeat(64)
  const plan = (...arguments_) => outputs(run("plan", ...arguments_))
  const digest = /^[a-f0-9]{64}$/

  const preview = plan("--mode", "preview")
  assert.deepInclude(preview, {
    restore: "true",
    generate: "true",
    "v3-ref": "v3",
    "v4-ref": "main",
    compile: "true",
  })
  assert.notProperty(preview, "save-cache")
  assert.match(preview.generator, digest)
  assert.match(preview.compiler, digest)

  assert.deepInclude(plan("--mode", "production"), {
    snapshot: "",
    restore: "true",
    generate: "false",
    compile: "false",
    generator: "",
    compiler: "",
  })
  const production = plan(
    "--mode",
    "production",
    "--snapshot",
    tag,
    "--compile",
    "true",
  )
  assert.equal(production.snapshot, tag)
  assert.match(production.compiler, digest)

  assert.deepInclude(plan("--mode", "publish", "--v3", v3, "--v4", v4), {
    restore: "false",
    generate: "true",
    "v3-ref": v3,
    "v4-ref": v4,
    compile: "false",
    compiler: "",
  })
  assert.deepInclude(plan("--mode", "archive", "--snapshot", tag), {
    snapshot: tag,
    restore: "true",
    generate: "false",
    compile: "true",
  })

  for (const [pattern, ...arguments_] of [
    [/Invalid --mode/, "--mode", "deploy"],
    [/Invalid --v3/, "--mode", "publish", "--v3", "v3", "--v4", v4],
    [/Invalid --v4/, "--mode", "publish", "--v3", v3],
    [
      /--snapshot does not apply to preview/,
      "--mode",
      "preview",
      "--snapshot",
      tag,
    ],
    [/--v3 does not apply to production/, "--mode", "production", "--v3", v3],
    [
      /--compile does not apply to archive/,
      "--mode",
      "archive",
      "--snapshot",
      tag,
      "--compile",
      "false",
    ],
    [
      /Unrecognized flag: --save-cache/,
      "--mode",
      "preview",
      "--save-cache",
      "true",
    ],
    [/Invalid --compile/, "--mode", "production", "--compile", "yes"],
    [/Invalid --snapshot/, "--mode", "production", "--snapshot", "latest"],
    [/Archive mode requires/, "--mode", "archive"],
  ]) {
    const failure = assert.throws(() => plan(...arguments_))
    assert.match(failure.stdout + failure.stderr, pattern)
  }
}, 60_000)

test("caches only compiled data from trusted production and archive runs", () => {
  const action = readFileSync(
    fileURLToPath(
      new URL(
        "../../../.github/actions/prepare-api/action.yml",
        import.meta.url,
      ),
    ),
    "utf8",
  )
  assert.notMatch(action, /actions\/cache@/)
  assert.notMatch(action, /GITHUB_ENV/)
  const steps = action.split(/\n    - /).slice(1)
  const saves = steps.filter((step) => step.includes("actions/cache/save@"))
  assert.lengthOf(saves, 1)
  const condition = saves[0].match(/if: >-\n((?: {8}.*\n)+)/)[1]
  assert.deepEqual(condition.trim().split(/\s*&&\s*/), [
    "github.event_name != 'pull_request_target'",
    "(inputs.mode == 'production' || inputs.mode == 'archive')",
    "steps.identity.outputs.source == 'snapshot'",
    "steps.compile.outcome == 'success'",
    "steps.compiled.outputs.cache-hit != 'true'",
  ])
  const restores = steps.filter((step) =>
    step.includes("actions/cache/restore@"),
  )
  assert.lengthOf(restores, 1)
  assert.match(restores[0], /path: apps\/web\/\.data\/api-compiled/)
  assert.notMatch(action, /save-cache/)
})

function outputs(text) {
  return Object.fromEntries(
    text
      .trimEnd()
      .split("\n")
      .map((line) => {
        const index = line.indexOf("=")
        return [line.slice(0, index), line.slice(index + 1)]
      }),
  )
}
