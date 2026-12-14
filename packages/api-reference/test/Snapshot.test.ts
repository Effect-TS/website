/**
 * Snapshot service behavior, run in process against a fake `gh` and `git`
 * and the real `tar`. snapshot.test.mjs runs every CLI command end to end.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as TestConsole from "effect/testing/TestConsole"
import { formatOutputs } from "../src/Snapshot.ts"
import type { FakeEnvironment } from "./fixtures/fake-gh.ts"
import {
  generator,
  makeSnapshot,
  nextV3,
  published,
  publishedManifest,
  repository,
  v3,
  v4,
  websiteRevision,
  writeDataset,
} from "./fixtures/snapshot.ts"

const digest = /^[a-f0-9]{64}$/

/** Fail unless the effect fails with an error whose report matches. */
const failure = Effect.fnUntraced(function* <R>(
  pattern: RegExp,
  effect: Effect.Effect<unknown, unknown, R>,
) {
  const error = yield* Effect.flip(effect)
  const report = Cause.pretty(Cause.fail(error))
  assert.match(report, pattern, report)
})

const temporaryDirectory = Effect.fnUntraced(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix })
})

const packageAssets = Effect.fnUntraced(function* (
  directory: string,
  id: string,
) {
  const data = join(directory, "api-reference")
  const assets = join(directory, "assets")
  writeDataset(data, "v3", v3)
  writeDataset(data, "v4", v4)
  const snapshot = yield* makeSnapshot({})
  yield* snapshot.package({
    data,
    output: assets,
    v3,
    v4,
    generator,
    websiteRevision,
    expectedId: id,
  })
  return assets
})

/** A temporary directory, a gh call log and the snapshot ID of v3 and v4. */
const release = Effect.gen(function* () {
  const directory = yield* temporaryDirectory("api-reference-release-")
  const log = join(directory, "gh.log")
  const baseEnvironment: FakeEnvironment = { GH_LOG: log }
  const id = yield* (yield* makeSnapshot(baseEnvironment)).id({
    v3,
    v4,
    generator,
  })
  return { directory, log, id, tag: `api-reference-${id}`, baseEnvironment }
})

/**
 * Two published snapshots: `tag` (v3 = a…) and a newer `nextTag` (v3 = e…).
 * Markers live in a file the fake gh appends to, as GitHub deployments would.
 */
const active = Effect.gen(function* () {
  const context = yield* release
  const { directory, id, tag, baseEnvironment } = context
  const nextId = yield* (yield* makeSnapshot(baseEnvironment)).id({
    v3: nextV3,
    v4,
    generator,
  })
  const nextTag = `api-reference-${nextId}`
  const deployments = join(directory, "deployments.json")
  const env: FakeEnvironment = {
    ...baseEnvironment,
    GH_DEPLOYMENTS: deployments,
    GH_RELEASE_STATE: published,
    GH_MANIFESTS: JSON.stringify({
      [tag]: publishedManifest(id, v3),
      [nextTag]: publishedManifest(nextId, nextV3),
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
  const record = (
    environment: FakeEnvironment,
    recordTag: string,
    revision = websiteRevision,
  ) =>
    Effect.flatMap(makeSnapshot(environment), (snapshot) =>
      snapshot.recordActive({
        repository,
        tag: recordTag,
        websiteRevision: revision,
      }),
    )
  const activeSnapshot = (
    environment: FakeEnvironment,
    options?: { readonly allowEmpty?: boolean },
  ) =>
    Effect.flatMap(makeSnapshot(environment), (snapshot) =>
      snapshot.active(repository, options),
    )
  const resolve = (environment: FakeEnvironment, resolveTag?: string) =>
    Effect.flatMap(makeSnapshot(environment), (snapshot) =>
      snapshot.resolve(repository, resolveTag),
    )
  const dispatch = (
    environment: FakeEnvironment,
    channel: string,
    revision: string,
  ) =>
    Effect.flatMap(makeSnapshot(environment), (snapshot) =>
      snapshot.prepare({
        eventName: "repository_dispatch",
        eventRepository: "Effect-TS/effect",
        eventChannel: channel,
        eventRevision: revision,
        repository,
        v3: "",
        v4: "",
        generator,
      }),
    )
  return {
    ...context,
    nextTag,
    deployments,
    env,
    record,
    active: activeSnapshot,
    resolve,
    dispatch,
  }
})

layer(NodeServices.layer)("Snapshot", (it) => {
  it.effect("rejects symbolic links in snapshots before packaging", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("api-reference-link-")
      const data = join(directory, "api-reference")
      writeDataset(data, "v3", v3)
      writeDataset(data, "v4", v4)
      symlinkSync("manifest.json", join(data, "v4", "module.json"))
      const snapshot = yield* makeSnapshot({})
      yield* failure(
        /SymbolicLink/,
        snapshot.create({
          data,
          output: join(directory, "manifest.json"),
          v3,
          v4,
          generator,
          websiteRevision,
        }),
      )
    }),
  )

  it.effect(
    "advances only the dispatched channel and rejects stale revisions",
    () =>
      Effect.gen(function* () {
        const {
          id: previousId,
          tag: previousTag,
          baseEnvironment,
        } = yield* release
        const dispatchWith = (comparison: string) =>
          Effect.flatMap(
            makeSnapshot({
              ...baseEnvironment,
              GH_COMPARISON: comparison,
              GH_RELEASE_STATES: JSON.stringify({ [previousTag]: published }),
              GH_MANIFEST: publishedManifest(previousId, v3),
              GH_RELEASES: JSON.stringify([
                {
                  draft: false,
                  prerelease: false,
                  published_at: "2026-08-21T00:00:00Z",
                  tag_name: previousTag,
                },
              ]),
            }),
            (snapshot) =>
              snapshot.prepare({
                eventName: "repository_dispatch",
                eventRepository: "Effect-TS/effect",
                eventChannel: "v3",
                eventRevision: nextV3,
                repository,
                v3: "",
                v4: "",
                generator,
              }),
          )
        const dispatch = yield* dispatchWith("ahead")
        yield* failure(/Refusing to move v3/, dispatchWith("behind"))
        assert.equal(dispatch.v3, nextV3)
        assert.equal(dispatch.v4, v4)
        assert.isFalse(dispatch.published)
      }),
  )

  it.effect(
    "rejects tampered, mislabeled and unpublished snapshots without touching data",
    () =>
      Effect.gen(function* () {
        const { directory, id, tag, baseEnvironment } = yield* release
        const assets = yield* packageAssets(directory, id)
        const target = join(directory, "web", "api-reference")
        const env: FakeEnvironment = {
          ...baseEnvironment,
          GH_ASSETS: assets,
          GH_RELEASE_STATE: published,
        }
        const restore = (
          environment: FakeEnvironment,
          restoreTag: string,
          requireGenerator?: string,
        ) =>
          Effect.flatMap(makeSnapshot(environment), (snapshot) =>
            snapshot.restore({
              repository,
              data: target,
              tag: restoreTag,
              requireGenerator,
            }),
          )
        yield* restore(env, tag)
        const expectFailure = Effect.fnUntraced(function* (
          pattern: RegExp,
          environment: FakeEnvironment,
          restoreTag: string,
          requireGenerator?: string,
        ) {
          yield* failure(
            pattern,
            restore(environment, restoreTag, requireGenerator),
          )
          assert.isTrue(existsSync(join(target, "v3", "manifest.json")))
        })

        const tampered = join(directory, "tampered")
        cpSync(assets, tampered, { recursive: true })
        appendFileSync(join(tampered, "api-reference.tar.gz"), "x")
        yield* expectFailure(
          /checksum mismatch/,
          { ...env, GH_ASSETS: tampered },
          tag,
        )
        yield* expectFailure(
          /does not match its release tag/,
          env,
          "api-reference-" + "0".repeat(64),
        )
        yield* expectFailure(
          /published, non-prerelease/,
          {
            ...env,
            GH_RELEASE_STATE: JSON.stringify({
              isDraft: false,
              isPrerelease: true,
            }),
          },
          tag,
        )
        yield* expectFailure(/Invalid --tag/, env, "latest")
        yield* expectFailure(/require-generator/, env, tag, "main")
      }),
  )

  it.effect(
    "refuses to replace unrelated directories or the working directory",
    () =>
      Effect.gen(function* () {
        const { directory, id, tag, baseEnvironment } = yield* release
        const snapshot = yield* makeSnapshot({
          ...baseEnvironment,
          GH_ASSETS: yield* packageAssets(directory, id),
          GH_RELEASE_STATE: published,
        })
        const unrelated = join(directory, "project")
        mkdirSync(join(unrelated, "v4"), { recursive: true })
        writeFileSync(join(unrelated, "package.json"), "{}")
        for (const [target, pattern] of [
          [unrelated, /unexpected entries package\.json/],
          [".", /contains the working directory/],
          [dirname(process.cwd()), /contains the working directory/],
        ] as const) {
          yield* failure(
            pattern,
            snapshot.restore({ repository, data: target, tag }),
          )
        }
        assert.deepEqual(readdirSync(unrelated).sort(), ["package.json", "v4"])
        assert.deepEqual(readdirSync(join(unrelated, "v4")), [])
        assert.deepEqual(readdirSync(directory).sort(), [
          "api-reference",
          "assets",
          "gh.log",
          "project",
        ])
      }),
  )

  it.effect("refuses outputs that span lines", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* formatOutputs({
          release: "4.1.0",
          published: false,
          tag: undefined,
        }),
        "release=4.1.0\npublished=false\ntag=\n",
      )
      for (const release of ["4.1.0\ninjected=true", "4.1.0\rinjected=true"]) {
        const failure = yield* Effect.flip(
          formatOutputs({ "v4-release": release }),
        )
        assert.match(failure.message, /v4-release must be a single line/)
      }
    }),
  )

  it.effect("identifies generated data against the checked-out revisions", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("api-reference-describe-")
      const data = join(directory, "api-reference")
      writeDataset(data, "v3", v3)
      writeDataset(data, "v4", v4)
      const snapshot = yield* makeSnapshot({})
      const id = yield* snapshot.id({ v3, v4, generator })
      const describe = (input: {
        readonly tag?: string
        readonly v3?: string
        readonly v4?: string
      }) => snapshot.describe({ data, generator, ...input })

      assert.deepInclude<object>(yield* describe({ v3, v4 }), {
        source: "generated",
        tag: undefined,
        id,
        cacheIdentity: "generated",
      })
      for (const [pattern, input] of [
        [/revision mismatch for v4/, { v3, v4: "e".repeat(40) }],
        [/both --v3 and --v4/, { v3 }],
        [/Invalid --v3/, { v3: "v3", v4 }],
        [/does not match snapshot/, { tag: "api-reference-" + "0".repeat(64) }],
      ] as const) {
        yield* failure(pattern, describe(input))
      }
    }),
  )

  it.effect("plans each preparation mode from explicit inputs", () =>
    Effect.gen(function* () {
      const tag = "api-reference-" + "a".repeat(64)
      const snapshot = yield* makeSnapshot({})
      const plan = (input: Partial<Parameters<typeof snapshot.plan>[0]>) =>
        snapshot.plan({
          mode: "",
          snapshot: "",
          v3: "",
          v4: "",
          compile: "",
          ...input,
        })

      const preview = yield* plan({ mode: "preview" })
      assert.deepInclude(preview, {
        restore: true,
        generate: true,
        v3Ref: "v3",
        v4Ref: "main",
        compile: true,
      })
      assert.match(preview.generator!, digest)
      assert.match(preview.compiler!, digest)

      assert.deepInclude(yield* plan({ mode: "production" }), {
        snapshot: "",
        restore: true,
        generate: false,
        compile: false,
        generator: undefined,
        compiler: undefined,
      })
      const production = yield* plan({
        mode: "production",
        snapshot: tag,
        compile: "true",
      })
      assert.equal(production.snapshot, tag)
      assert.match(production.compiler!, digest)

      assert.deepInclude(yield* plan({ mode: "publish", v3, v4 }), {
        restore: false,
        generate: true,
        v3Ref: v3,
        v4Ref: v4,
        compile: false,
        compiler: undefined,
      })
      assert.deepInclude(yield* plan({ mode: "archive", snapshot: tag }), {
        snapshot: tag,
        restore: true,
        generate: false,
        compile: true,
      })

      for (const [pattern, input] of [
        [/Invalid --mode/, { mode: "deploy" }],
        [/Invalid --v3/, { mode: "publish", v3: "v3", v4 }],
        [/Invalid --v4/, { mode: "publish", v3 }],
        [
          /--snapshot does not apply to preview/,
          { mode: "preview", snapshot: tag },
        ],
        [/--v3 does not apply to production/, { mode: "production", v3 }],
        [
          /--compile does not apply to archive/,
          { mode: "archive", snapshot: tag, compile: "false" },
        ],
        [/Invalid --compile/, { mode: "production", compile: "yes" }],
        [/Invalid --snapshot/, { mode: "production", snapshot: "latest" }],
        [/Archive mode requires/, { mode: "archive" }],
      ] as const) {
        yield* failure(pattern, plan(input))
      }
    }),
  )

  it.effect(
    "caches only compiled data from trusted production and archive runs",
    () =>
      Effect.sync(() => {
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
        const saves = steps.filter((step) =>
          step.includes("actions/cache/save@"),
        )
        assert.lengthOf(saves, 1)
        const condition = saves[0].match(/if: >-\n((?: {8}.*\n)+)/)![1]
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
      }),
  )

  it.effect(
    "falls back to the latest published snapshot only before any marker exists",
    () =>
      Effect.gen(function* () {
        const { env, nextTag, active: read, resolve } = yield* active
        assert.deepEqual<object>(yield* read(env), {
          tag: nextTag,
          source: "latest",
          websiteRevision: undefined,
        })
        assert.equal(yield* resolve(env), nextTag)
        yield* failure(
          /No valid published API reference snapshot/,
          resolve({ ...env, GH_RELEASES: "[]" }),
        )
      }),
  )

  it.effect(
    "records a verified published snapshot and keeps it when a later release is not deployed",
    () =>
      Effect.gen(function* () {
        const {
          env,
          tag,
          nextTag,
          deployments,
          log,
          record,
          active: read,
          resolve,
          dispatch,
        } = yield* active
        // Recorded before the next release, so its failed deployment cannot drift.
        assert.equal(yield* record(env, tag), tag)
        const [marker] = JSON.parse(readFileSync(deployments, "utf8"))
        assert.deepInclude(marker, {
          ref: websiteRevision,
          task: "api-reference-active",
          environment: "Production",
          auto_merge: false,
          required_contexts: [],
          payload: { schemaVersion: 1, tag, websiteRevision },
        })
        assert.deepEqual<object>(yield* read(env), {
          tag,
          source: "marker",
          websiteRevision,
        })
        // nextTag is the latest published release, but no deployment recorded it.
        assert.equal(yield* resolve(env), tag)
        assert.notInclude(yield* resolve(env), nextTag)
        // A v4 dispatch pairs with the active v3, not the undeployed one.
        const prepared = yield* dispatch(env, "v4", "f".repeat(40))
        assert.equal(prepared.v3, v3)
        assert.equal(prepared.v4, "f".repeat(40))
        assert.equal(prepared.base, tag)
        assert.notMatch(readFileSync(log, "utf8"), /releases\?per_page/)
      }),
  )

  it.effect(
    "moves the active snapshot back on a rollback to an older release",
    () =>
      Effect.gen(function* () {
        const {
          env,
          tag,
          nextTag,
          record,
          active: read,
          resolve,
          dispatch,
        } = yield* active
        yield* record(env, nextTag)
        assert.equal(yield* resolve(env), nextTag)
        assert.equal((yield* dispatch(env, "v4", "f".repeat(40))).v3, nextV3)
        yield* record(env, tag, "9".repeat(40))
        assert.deepEqual<object>(yield* read(env), {
          tag,
          source: "marker",
          websiteRevision: "9".repeat(40),
        })
        assert.equal(yield* resolve(env), tag)
        assert.equal((yield* dispatch(env, "v4", "f".repeat(40))).v3, v3)
      }),
  )

  it.effect(
    "refuses to record unpublished, mislabeled or malformed inputs",
    () =>
      Effect.gen(function* () {
        const { env, tag, nextTag, deployments, record } = yield* active
        const { GH_RELEASE_STATE: _, ...unpublished } = env
        yield* failure(/published, non-prerelease/, record(unpublished, tag))
        // The release under this tag carries another snapshot's manifest.
        const manifests = JSON.parse(env.GH_MANIFESTS!)
        yield* failure(
          /does not match its release tag/,
          record(
            {
              ...env,
              GH_MANIFESTS: JSON.stringify({ [tag]: manifests[nextTag] }),
            },
            tag,
          ),
        )
        yield* failure(/Invalid --tag/, record(env, "latest"))
        yield* failure(/Invalid --tag/, record(env, nextTag + "\nx=y"))
        yield* failure(/website-revision/, record(env, tag, "main"))
        assert.isFalse(existsSync(deployments))
      }),
  )

  it.effect(
    "fails closed when the newest marker is malformed or markers are unavailable",
    () =>
      Effect.gen(function* () {
        const {
          env,
          tag,
          deployments,
          record,
          active: read,
          resolve,
          dispatch,
        } = yield* active
        yield* record(env, tag)
        const [valid] = JSON.parse(readFileSync(deployments, "utf8"))
        for (const newest of [
          { ...valid, id: 999, payload: { ...valid.payload, tag: "latest" } },
          { ...valid, id: 999, payload: "{}" },
          { ...valid, id: 999, sha: "9".repeat(40) },
          { ...valid, id: 999, task: "deploy" },
        ]) {
          writeFileSync(deployments, JSON.stringify([newest, valid]))
          yield* failure(/active API reference snapshot marker/i, read(env))
          yield* failure(/active API reference snapshot marker/i, resolve(env))
          yield* failure(
            /active API reference snapshot marker/i,
            dispatch(env, "v4", "f".repeat(40)),
          )
        }
        writeFileSync(deployments, "{")
        yield* failure(/active API reference snapshot marker/i, resolve(env))
        yield* failure(
          /Unable to read the active/,
          resolve({ ...env, GH_DEPLOYMENTS_FAIL: "1" }),
        )
      }),
  )

  it.effect("lets explicit pins skip the marker entirely", () =>
    Effect.gen(function* () {
      const { env, tag, log, resolve } = yield* active
      writeFileSync(log, "")
      const unavailable = { ...env, GH_DEPLOYMENTS_FAIL: "1" }
      assert.equal(yield* resolve(unavailable, tag), tag)
      const snapshot = yield* makeSnapshot(unavailable)
      const prepared = yield* snapshot.prepare({
        eventName: "workflow_dispatch",
        repository,
        v3,
        v4,
        generator,
      })
      assert.isTrue(prepared.published)
      assert.isUndefined(prepared.base)
      assert.notMatch(readFileSync(log, "utf8"), /deployments/)
    }),
  )

  it.effect(
    "reads every page of markers and fails closed on a malformed page",
    () =>
      Effect.gen(function* () {
        const {
          env,
          tag,
          nextTag,
          deployments,
          log,
          record,
          active: read,
        } = yield* active
        yield* record(env, nextTag)
        yield* record(env, tag, "9".repeat(40))
        const paged = { ...env, GH_DEPLOYMENTS_PAGE_SIZE: "1" }
        const newest = {
          tag,
          source: "marker",
          websiteRevision: "9".repeat(40),
        }
        // The newest marker is alone on the second page.
        assert.deepEqual<object>(yield* read(paged), newest)
        // And GitHub's order does not matter either.
        const [older, newer] = JSON.parse(readFileSync(deployments, "utf8"))
        writeFileSync(deployments, JSON.stringify([newer, older]))
        assert.deepEqual<object>(yield* read(paged), newest)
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
          yield* failure(
            /active API reference snapshot marker/i,
            read({ ...env, GH_DEPLOYMENT_PAGES: pages }),
          )
        }
      }),
  )

  it.effect(
    "allows an empty active snapshot only when nothing was ever published",
    () =>
      Effect.gen(function* () {
        const {
          env,
          tag,
          nextTag,
          deployments,
          record,
          active: read,
        } = yield* active
        const allowEmpty = (environment: FakeEnvironment) =>
          read(environment, { allowEmpty: true })
        const empty = { ...env, GH_RELEASES: "[]" }
        assert.deepEqual<object>(yield* allowEmpty(empty), {
          tag: "",
          source: "none",
          websiteRevision: undefined,
        })
        // Without the flag, the same repository still fails.
        yield* failure(/No valid published API reference snapshot/, read(empty))
        assert.deepEqual<object>(yield* allowEmpty(env), {
          tag: nextTag,
          source: "latest",
          websiteRevision: undefined,
        })
        // Read failures are never mistaken for absence.
        yield* failure(
          /Unable to read the active/,
          allowEmpty({ ...empty, GH_DEPLOYMENTS_FAIL: "1" }),
        )
        yield* failure(
          /Unable to (read the active|list releases)/,
          allowEmpty({ ...empty, GH_RELEASES_FAIL: "1" }),
        )
        yield* failure(
          /active API reference snapshot marker/i,
          allowEmpty({ ...empty, GH_DEPLOYMENT_PAGES: "{}" }),
        )
        yield* record(env, tag)
        // A marker wins even when the releases have since disappeared.
        assert.deepEqual<object>(yield* allowEmpty(empty), {
          tag,
          source: "marker",
          websiteRevision,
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
        yield* failure(
          /active API reference snapshot marker/i,
          allowEmpty(empty),
        )
      }),
  )

  it.effect("reads every page of releases before falling back to none", () =>
    Effect.gen(function* () {
      const { env, tag, nextTag, log, active: read } = yield* active
      const allowEmpty = (environment: FakeEnvironment) =>
        read(environment, { allowEmpty: true })
      const release = (
        tag_name: string,
        published_at: unknown,
        flags: object = {},
      ) => ({
        draft: false,
        prerelease: false,
        published_at,
        tag_name,
        ...flags,
      })
      const paged = (releases: ReadonlyArray<unknown>) => ({
        ...env,
        GH_RELEASES: JSON.stringify(releases),
        GH_RELEASES_PAGE_SIZE: "1",
      })
      // The only eligible snapshot is alone on the last page.
      assert.deepEqual<object>(
        yield* allowEmpty(
          paged([
            release(nextTag, "2026-08-23T00:00:00Z", { draft: true }),
            release(nextTag, "2026-08-23T00:00:00Z", { prerelease: true }),
            release("v1.0.0", "2026-08-23T00:00:00Z"),
            release(tag, "2026-08-21T00:00:00Z"),
          ]),
        ),
        { tag, source: "latest", websiteRevision: undefined },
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
        assert.equal((yield* allowEmpty(paged(releases))).tag, nextTag)
      }
      assert.deepEqual<object>(
        yield* allowEmpty({ ...env, GH_RELEASE_PAGES: "[[]]" }),
        { tag: "", source: "none", websiteRevision: undefined },
      )
      const valid = release(tag, "2026-08-21T00:00:00Z")
      for (const pages of [
        [[valid], {}],
        [[valid], [{ ...valid, published_at: 1 }]],
        // A single unslurped page is not a list of pages.
        [valid],
      ]) {
        yield* failure(
          /invalid release list/,
          allowEmpty({ ...env, GH_RELEASE_PAGES: JSON.stringify(pages) }),
        )
      }
    }),
  )

  it.effect(
    "marks a recorded marker successful without deactivating other deployments",
    () =>
      Effect.gen(function* () {
        const { env, tag, deployments, record, active: read } = yield* active
        const statuses = deployments + ".statuses"
        assert.equal(yield* record(env, tag), tag)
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

        // A status failure keeps the marker and only warns.
        assert.equal(
          yield* record({ ...env, GH_STATUSES_FAIL: "1" }, tag, "9".repeat(40)),
          tag,
        )
        const warnings = (yield* TestConsole.errorLines).join("\n")
        assert.match(
          warnings,
          /Warning: .*marker 101 .*could not mark it successful/,
        )
        assert.match(warnings, /HTTP 502/)
        assert.isFalse(existsSync(statuses))
        assert.deepEqual<object>(yield* read(env), {
          tag,
          source: "marker",
          websiteRevision: "9".repeat(40),
        })

        // An unusable creation response fails before any status is written.
        for (const created of ["{}", '{"id":"102"}', '{"id":0}', "not json"]) {
          yield* failure(
            /invalid deployment/,
            record({ ...env, GH_DEPLOYMENT_CREATED: created }, tag),
          )
        }
        assert.isFalse(existsSync(statuses))
      }),
  )
})
