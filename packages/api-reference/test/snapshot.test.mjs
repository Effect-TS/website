import { execFileSync, spawnSync } from "node:child_process"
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
import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"

const arguments_ = process.argv.slice(2)
appendFileSync(process.env.GH_LOG, arguments_.join(" ") + "\\n")
if (arguments_[0] === "repo" && arguments_[1] === "view") {
  process.stdout.write('{"nameWithOwner":"effect-ts/website"}')
} else if (arguments_[0] === "api" && arguments_.some((argument) => argument.includes("/deployments"))) {
  if (process.env.GH_DEPLOYMENTS_FAIL !== undefined) {
    console.error("HTTP 403: Resource not accessible by integration")
    process.exit(1)
  }
  const file = process.env.GH_DEPLOYMENTS
  const stored = file !== undefined && existsSync(file) ? readFileSync(file, "utf8") : "[]"
  if (arguments_.some((argument) => argument.endsWith("/statuses"))) {
    if (process.env.GH_STATUSES_FAIL !== undefined) {
      console.error("HTTP 502: Bad Gateway")
      process.exit(1)
    }
    const body = JSON.parse(readFileSync(0, "utf8"))
    const id = Number(arguments_.find((argument) => argument.endsWith("/statuses")).split("/").at(-2))
    appendFileSync(file + ".statuses", JSON.stringify({ id, ...body }) + "\\n")
    process.stdout.write("{}")
  } else if (arguments_[1] === "--method") {
    const body = JSON.parse(readFileSync(0, "utf8"))
    const deployments = JSON.parse(stored)
    // Listed oldest first, so readers must not rely on GitHub's order.
    const created = { ...body, id: deployments.length + 100, sha: body.ref }
    deployments.push(created)
    writeFileSync(file, JSON.stringify(deployments))
    process.stdout.write(process.env.GH_DEPLOYMENT_CREATED ?? JSON.stringify(created))
  } else if (process.env.GH_DEPLOYMENT_PAGES !== undefined) {
    process.stdout.write(process.env.GH_DEPLOYMENT_PAGES)
  } else if (arguments_.includes("--paginate") && arguments_.includes("--slurp")) {
    // gh --paginate --slurp prints every page as one array of pages.
    let deployments
    try {
      deployments = JSON.parse(stored)
    } catch {
      process.stdout.write(stored)
      process.exit(0)
    }
    const size = Number(process.env.GH_DEPLOYMENTS_PAGE_SIZE ?? 100)
    const pages = []
    for (let index = 0; index === 0 || index < deployments.length; index += size) {
      pages.push(deployments.slice(index, index + size))
    }
    process.stdout.write(JSON.stringify(pages))
  } else {
    process.stdout.write(stored)
  }
} else if (arguments_[0] === "api" && arguments_[1].includes("/compare/")) {
 process.stdout.write(process.env.GH_COMPARISON??"ahead")
} else if (arguments_[0] === "api") {
  if (process.env.GH_RELEASES_FAIL !== undefined) {
    console.error("HTTP 500: Internal Server Error")
    process.exit(1)
  }
  if (process.env.GH_RELEASE_PAGES !== undefined) {
    process.stdout.write(process.env.GH_RELEASE_PAGES)
  } else if (arguments_.includes("--paginate") && arguments_.includes("--slurp")) {
    // Like gh, an empty listing is still one empty page.
    const releases = JSON.parse(process.env.GH_RELEASES ?? "[]")
    const size = Number(process.env.GH_RELEASES_PAGE_SIZE ?? 100)
    const pages = []
    for (let index = 0; index === 0 || index < releases.length; index += size) {
      pages.push(releases.slice(index, index + size))
    }
    process.stdout.write(JSON.stringify(pages))
  } else {
    process.stdout.write(process.env.GH_RELEASES ?? "[]")
  }
} else if (arguments_[0] === "release" && arguments_[1] === "view") {
  const state = process.env.GH_RELEASE_STATES === undefined
    ? process.env.GH_RELEASE_STATE
    : JSON.parse(process.env.GH_RELEASE_STATES)[arguments_[2]]
  if (state === undefined) {
    console.error("release not found")
    process.exit(1)
  }
  process.stdout.write(state)
} else if (arguments_[0] === "release" && arguments_[1] === "download") {
  const directory = arguments_[arguments_.indexOf("--dir") + 1]
  if (process.env.GH_MANIFESTS !== undefined) {
    writeFileSync(directory + "/manifest.json", JSON.parse(process.env.GH_MANIFESTS)[arguments_[2]] ?? "{}")
  } else if (process.env.GH_ASSETS === undefined) {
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
          GH_RELEASE_STATES: JSON.stringify({ [previousTag]: published }),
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

/**
 * Two published snapshots: `tag` (v3 = a…) and a newer `nextTag` (v3 = e…).
 * Markers live in a file the fake gh appends to, as GitHub deployments would.
 */
function activeTest(name, check) {
  releaseTest(name, (context) => {
    const { directory, id, tag, baseEnvironment } = context
    const nextV3 = "e".repeat(40)
    const nextId = run(
      "id",
      "--v3",
      nextV3,
      "--v4",
      v4,
      "--generator",
      generator,
    )
    const nextTag = `api-reference-${nextId}`
    const manifest = (snapshotId, v3Revision) =>
      JSON.stringify({
        schemaVersion: 1,
        snapshotId,
        generatedAt: "2026-08-21T00:00:00.000Z",
        websiteRevision,
        generator,
        channels: { v3: { revision: v3Revision }, v4: { revision: v4 } },
      })
    const deployments = join(directory, "deployments.json")
    const env = {
      ...baseEnvironment,
      GH_DEPLOYMENTS: deployments,
      GH_RELEASE_STATE: published,
      GH_MANIFESTS: JSON.stringify({
        [tag]: manifest(id, v3),
        [nextTag]: manifest(nextId, nextV3),
      }),
      GH_RELEASES: JSON.stringify(
        [tag, nextTag].map((tag_name, index) => ({
          draft: false,
          prerelease: false,
          published_at: `2026-08-2${index + 1}T00:00:00Z`,
          tag_name,
        })),
      ),
    }
    const cli = (environment, ...arguments_) =>
      runWithEnvironment(environment, ...arguments_)
    const record = (environment, recordTag, revision = websiteRevision) =>
      cli(
        environment,
        "record-active",
        "--repository",
        "effect-ts/website",
        "--tag",
        recordTag,
        "--website-revision",
        revision,
      )
    const active = (environment) =>
      outputs(cli(environment, "active", "--repository", "effect-ts/website"))
    const resolve = (environment, ...arguments_) =>
      cli(
        environment,
        "resolve",
        "--repository",
        "effect-ts/website",
        ...arguments_,
      )
    const dispatch = (environment, channel, revision) =>
      outputs(
        cli(
          environment,
          "prepare",
          "--event-name",
          "repository_dispatch",
          "--event-repository",
          "Effect-TS/effect",
          "--event-channel",
          channel,
          "--event-revision",
          revision,
          "--repository",
          "effect-ts/website",
          "--v3",
          "",
          "--v4",
          "",
          "--generator",
          generator,
        ),
      )
    const failure = (pattern, effect) => {
      const error = assert.throws(effect)
      const output = error.stdout + error.stderr
      assert.match(output, pattern, output)
    }
    check({
      ...context,
      nextV3,
      nextTag,
      deployments,
      env,
      record,
      active,
      resolve,
      dispatch,
      failure,
    })
  })
}

activeTest(
  "falls back to the latest published snapshot only before any marker exists",
  ({ env, nextTag, active, resolve, failure }) => {
    assert.deepEqual(active(env), {
      tag: nextTag,
      source: "latest",
      "website-revision": "",
    })
    assert.equal(resolve(env), nextTag)
    failure(/No valid published API reference snapshot/, () =>
      resolve({ ...env, GH_RELEASES: "[]" }),
    )
  },
)

activeTest(
  "records a verified published snapshot and keeps it when a later release is not deployed",
  ({
    env,
    tag,
    nextTag,
    deployments,
    log,
    record,
    active,
    resolve,
    dispatch,
  }) => {
    // Recorded before the next release, so its failed deployment cannot drift.
    assert.equal(record(env, tag), tag)
    const [marker] = JSON.parse(readFileSync(deployments, "utf8"))
    assert.deepInclude(marker, {
      ref: websiteRevision,
      task: "api-reference-active",
      environment: "Production",
      auto_merge: false,
      required_contexts: [],
      payload: { schemaVersion: 1, tag, websiteRevision },
    })
    assert.deepEqual(active(env), {
      tag,
      source: "marker",
      "website-revision": websiteRevision,
    })
    // nextTag is the latest published release, but no deployment recorded it.
    assert.equal(resolve(env), tag)
    assert.notInclude(resolve(env), nextTag)
    // A v4 dispatch pairs with the active v3, not the undeployed one.
    const prepared = dispatch(env, "v4", "f".repeat(40))
    assert.equal(prepared.v3, v3)
    assert.equal(prepared.v4, "f".repeat(40))
    assert.equal(prepared.base, tag)
    assert.notMatch(readFileSync(log, "utf8"), /releases\?per_page/)
  },
)

activeTest(
  "moves the active snapshot back on a rollback to an older release",
  ({ env, tag, nextTag, nextV3, record, active, resolve, dispatch }) => {
    record(env, nextTag)
    assert.equal(resolve(env), nextTag)
    assert.equal(dispatch(env, "v4", "f".repeat(40)).v3, nextV3)
    record(env, tag, "9".repeat(40))
    assert.deepEqual(active(env), {
      tag,
      source: "marker",
      "website-revision": "9".repeat(40),
    })
    assert.equal(resolve(env), tag)
    assert.equal(dispatch(env, "v4", "f".repeat(40)).v3, v3)
  },
)

activeTest(
  "refuses to record unpublished, mislabeled or malformed inputs",
  ({ env, tag, nextTag, deployments, record, failure }) => {
    const { GH_RELEASE_STATE: _, ...unpublished } = env
    failure(/published, non-prerelease/, () => record(unpublished, tag))
    // The release under this tag carries another snapshot's manifest.
    const manifests = JSON.parse(env.GH_MANIFESTS)
    failure(/does not match its release tag/, () =>
      record(
        {
          ...env,
          GH_MANIFESTS: JSON.stringify({ [tag]: manifests[nextTag] }),
        },
        tag,
      ),
    )
    failure(/Invalid --tag/, () => record(env, "latest"))
    failure(/Invalid --tag/, () => record(env, nextTag + "\nx=y"))
    failure(/website-revision/, () => record(env, tag, "main"))
    assert.isFalse(existsSync(deployments))
  },
)

activeTest(
  "fails closed when the newest marker is malformed or markers are unavailable",
  ({ env, tag, deployments, record, active, resolve, dispatch, failure }) => {
    record(env, tag)
    const [valid] = JSON.parse(readFileSync(deployments, "utf8"))
    for (const newest of [
      { ...valid, id: 999, payload: { ...valid.payload, tag: "latest" } },
      { ...valid, id: 999, payload: "{}" },
      { ...valid, id: 999, sha: "9".repeat(40) },
      { ...valid, id: 999, task: "deploy" },
    ]) {
      writeFileSync(deployments, JSON.stringify([newest, valid]))
      failure(/active API reference snapshot marker/i, () => active(env))
      failure(/active API reference snapshot marker/i, () => resolve(env))
      failure(/active API reference snapshot marker/i, () =>
        dispatch(env, "v4", "f".repeat(40)),
      )
    }
    writeFileSync(deployments, "{")
    failure(/active API reference snapshot marker/i, () => resolve(env))
    failure(/Unable to read the active/, () =>
      resolve({ ...env, GH_DEPLOYMENTS_FAIL: "1" }),
    )
  },
)

activeTest(
  "lets explicit pins skip the marker entirely",
  ({ env, tag, log, resolve }) => {
    writeFileSync(log, "")
    const unavailable = { ...env, GH_DEPLOYMENTS_FAIL: "1" }
    assert.equal(resolve(unavailable, "--tag", tag), tag)
    assert.match(
      runWithEnvironment(
        unavailable,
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
      /published=true\nbase=\n$/,
    )
    assert.notMatch(readFileSync(log, "utf8"), /deployments/)
  },
)

activeTest(
  "reads every page of markers and fails closed on a malformed page",
  ({ env, tag, nextTag, deployments, log, record, active, failure }) => {
    record(env, nextTag)
    record(env, tag, "9".repeat(40))
    const paged = { ...env, GH_DEPLOYMENTS_PAGE_SIZE: "1" }
    const newest = {
      tag,
      source: "marker",
      "website-revision": "9".repeat(40),
    }
    // The newest marker is alone on the second page.
    assert.deepEqual(active(paged), newest)
    // And GitHub's order does not matter either.
    const [older, newer] = JSON.parse(readFileSync(deployments, "utf8"))
    writeFileSync(deployments, JSON.stringify([newer, older]))
    assert.deepEqual(active(paged), newest)
    assert.match(
      readFileSync(log, "utf8"),
      /^api --paginate --slurp repos\/effect-ts\/website\/deployments\?/m,
    )
    for (const pages of [
      JSON.stringify([[older], { id: 999 }]),
      JSON.stringify([[older], [{ id: "999" }]]),
      // A single unslurped page is not a list of pages.
      JSON.stringify([older, newer]),
    ]) {
      failure(/active API reference snapshot marker/i, () =>
        active({ ...env, GH_DEPLOYMENT_PAGES: pages }),
      )
    }
  },
)

activeTest(
  "allows an empty active snapshot only when nothing was ever published",
  ({ env, tag, nextTag, deployments, record, active, failure }) => {
    const allowEmpty = (environment) =>
      outputs(
        runWithEnvironment(
          environment,
          "active",
          "--repository",
          "effect-ts/website",
          "--allow-empty",
        ),
      )
    const empty = { ...env, GH_RELEASES: "[]" }
    assert.deepEqual(allowEmpty(empty), {
      tag: "",
      source: "none",
      "website-revision": "",
    })
    // Without the flag, the same repository still fails.
    failure(/No valid published API reference snapshot/, () => active(empty))
    assert.deepEqual(allowEmpty(env), {
      tag: nextTag,
      source: "latest",
      "website-revision": "",
    })
    // Read failures are never mistaken for absence.
    failure(/Unable to read the active/, () =>
      allowEmpty({ ...empty, GH_DEPLOYMENTS_FAIL: "1" }),
    )
    failure(/Unable to (read the active|list releases)/, () =>
      allowEmpty({ ...empty, GH_RELEASES_FAIL: "1" }),
    )
    failure(/active API reference snapshot marker/i, () =>
      allowEmpty({ ...empty, GH_DEPLOYMENT_PAGES: "{}" }),
    )
    record(env, tag)
    // A marker wins even when the releases have since disappeared.
    assert.deepEqual(allowEmpty(empty), {
      tag,
      source: "marker",
      "website-revision": websiteRevision,
    })
    writeFileSync(
      deployments,
      JSON.stringify([
        {
          ...JSON.parse(readFileSync(deployments, "utf8"))[0],
          id: 999,
          task: "deploy",
        },
      ]),
    )
    failure(/active API reference snapshot marker/i, () => allowEmpty(empty))
  },
)

activeTest(
  "reads every page of releases before falling back to none",
  ({ env, tag, nextTag, log, failure }) => {
    const allowEmpty = (environment) =>
      outputs(
        runWithEnvironment(
          environment,
          "active",
          "--repository",
          "effect-ts/website",
          "--allow-empty",
        ),
      )
    const release = (tag_name, published_at, flags = {}) => ({
      draft: false,
      prerelease: false,
      published_at,
      tag_name,
      ...flags,
    })
    const paged = (releases) => ({
      ...env,
      GH_RELEASES: JSON.stringify(releases),
      GH_RELEASES_PAGE_SIZE: "1",
    })
    // The only eligible snapshot is alone on the last page.
    assert.deepEqual(
      allowEmpty(
        paged([
          release(nextTag, "2026-08-23T00:00:00Z", { draft: true }),
          release(nextTag, "2026-08-23T00:00:00Z", { prerelease: true }),
          release("v1.0.0", "2026-08-23T00:00:00Z"),
          release(tag, "2026-08-21T00:00:00Z"),
        ]),
      ),
      { tag, source: "latest", "website-revision": "" },
    )
    assert.match(
      readFileSync(log, "utf8"),
      /^api --paginate --slurp repos\/effect-ts\/website\/releases\?/m,
    )
    // The newest publication wins whichever page it is on.
    for (const releases of [
      [
        release(nextTag, "2026-08-22T00:00:00Z"),
        release(tag, "2026-08-21T00:00:00Z"),
      ],
      [
        release(tag, "2026-08-21T00:00:00Z"),
        release(nextTag, "2026-08-22T00:00:00Z"),
      ],
    ]) {
      assert.equal(allowEmpty(paged(releases)).tag, nextTag)
    }
    assert.deepEqual(allowEmpty({ ...env, GH_RELEASE_PAGES: "[[]]" }), {
      tag: "",
      source: "none",
      "website-revision": "",
    })
    const valid = release(tag, "2026-08-21T00:00:00Z")
    for (const pages of [
      [[valid], {}],
      [[valid], [{ ...valid, published_at: 1 }]],
      // A single unslurped page is not a list of pages.
      [valid],
    ]) {
      failure(/invalid release list/, () =>
        allowEmpty({ ...env, GH_RELEASE_PAGES: JSON.stringify(pages) }),
      )
    }
  },
)

activeTest(
  "marks a recorded marker successful without deactivating other deployments",
  ({ env, tag, deployments, record, active, failure }) => {
    const statuses = deployments + ".statuses"
    assert.equal(record(env, tag), tag)
    assert.deepEqual(
      readFileSync(statuses, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [
        {
          id: 100,
          state: "success",
          auto_inactive: false,
          description: `API reference ${tag}`,
        },
      ],
    )
    rmSync(statuses)

    // A status failure keeps the marker, warns on stderr, and keeps stdout clean.
    const result = spawnSync(
      process.execPath,
      [
        script,
        "snapshot",
        "record-active",
        "--repository",
        "effect-ts/website",
        "--tag",
        tag,
        "--website-revision",
        "9".repeat(40),
      ],
      {
        encoding: "utf8",
        env: { ...env, GH_STATUSES_FAIL: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, tag)
    assert.match(
      result.stderr,
      /Warning: .*marker 101 .*could not mark it successful/,
    )
    assert.match(result.stderr, /HTTP 502/)
    assert.isFalse(existsSync(statuses))
    assert.deepEqual(active(env), {
      tag,
      source: "marker",
      "website-revision": "9".repeat(40),
    })

    // An unusable creation response fails before any status is written.
    for (const created of ["{}", '{"id":"102"}', '{"id":0}', "not json"]) {
      failure(/invalid deployment/, () =>
        record({ ...env, GH_DEPLOYMENT_CREATED: created }, tag),
      )
    }
    assert.isFalse(existsSync(statuses))
  },
)
