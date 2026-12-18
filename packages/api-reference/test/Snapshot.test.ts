/**
 * Snapshot service behavior, run in process against a fake `gh` and `git`
 * and the real `tar`. snapshot.test.mjs runs CLI smoke tests end to end.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import * as Crypto from "node:crypto"
import * as Fs from "node:fs"
import * as Path from "node:path"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as TestConsole from "effect/testing/TestConsole"
import * as GitHub from "../src/GitHub.ts"
import * as Process from "../src/Process.ts"
import * as Snapshot from "../src/Snapshot.ts"
import type { FakeEnvironment } from "./fixtures/fake-gh.ts"
import {
  fakeRunner,
  generator,
  makeSnapshot,
  nextV3,
  nextV4,
  published,
  publishedManifest,
  releaseItem,
  repository,
  snapshotIdFor,
  v3,
  v4,
  websiteRevision,
  writeDataset,
} from "./fixtures/snapshot.ts"

const failure = Effect.fnUntraced(function* <R>(
  pattern: RegExp,
  effect: Effect.Effect<unknown, unknown, R>,
) {
  const report = Cause.pretty(Cause.fail(yield* Effect.flip(effect)))
  assert.match(report, pattern, report)
})

const writePair = (dir: string, v3Rev: string = v3, v4Rev: string = v4) => {
  writeDataset(dir, "v3", v3Rev)
  writeDataset(dir, "v4", v4Rev)
}

const state = (isDraft: boolean, isPrerelease: boolean) =>
  JSON.stringify({ isDraft, isPrerelease })

const withSnapshot = <A, E>(
  env: FakeEnvironment,
  use: (snapshot: Snapshot.Snapshot["Service"]) => Effect.Effect<A, E>,
) => Effect.flatMap(makeSnapshot(env), use)

const packageAssets = Effect.fnUntraced(function* (
  dir: string,
  id: string,
  v3Rev: string = v3,
  v4Rev: string = v4,
) {
  const data = Path.join(dir, "api-reference")
  const assets = Path.join(dir, "assets")
  writePair(data, v3Rev, v4Rev)
  yield* withSnapshot({}, (s) =>
    s.package({
      data,
      output: assets,
      v3: v3Rev,
      v4: v4Rev,
      generator,
      websiteRevision,
      expectedId: id,
    }),
  )
  return assets
})

/**
 * Temporary workspace with a `gh` log, deployments store, and two published
 * snapshots: `tag` (v3 = a…) and a newer `nextTag` (v3 = e…).
 */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "api-ref-snap-" })
  const log = Path.join(dir, "gh.log")
  const deployments = Path.join(dir, "deployments.json")
  const id = snapshotIdFor(v3, v4)
  const tag = `api-reference-${id}`
  const nextId = snapshotIdFor(nextV3, v4)
  const nextTag = `api-reference-${nextId}`
  const baseEnv: FakeEnvironment = { GH_LOG: log }
  const env: FakeEnvironment = {
    ...baseEnv,
    GH_DEPLOYMENTS: deployments,
    GH_RELEASE_STATE: published,
    GH_MANIFESTS: JSON.stringify({
      [tag]: publishedManifest(id, v3),
      [nextTag]: publishedManifest(nextId, nextV3),
    }),
    GH_RELEASES: JSON.stringify([
      releaseItem(tag, "2026-08-21T00:00:00Z"),
      releaseItem(nextTag, "2026-08-22T00:00:00Z"),
    ]),
  }
  const readLog = () => (Fs.existsSync(log) ? Fs.readFileSync(log, "utf8") : "")
  return {
    dir,
    log,
    deployments,
    id,
    tag,
    nextId,
    nextTag,
    baseEnv,
    env,
    readLog,
    clearLog: () => Fs.writeFileSync(log, ""),
    deploymentReads: () =>
      readLog()
        .split("\n")
        .filter((line) => line.includes("/deployments?")).length,
    record: (e: FakeEnvironment, t: string, rev: string = websiteRevision) =>
      withSnapshot(e, (s) =>
        s.recordActive({ repository, tag: t, websiteRevision: rev }),
      ),
    active: (e: FakeEnvironment, allowEmpty = false) =>
      withSnapshot(e, (s) => s.active(repository, { allowEmpty })),
    dispatch: (
      e: FakeEnvironment,
      channel: string,
      revision: string,
      overrides: Partial<Snapshot.PrepareInput> = {},
    ) =>
      withSnapshot(e, (s) =>
        s.prepare({
          eventName: "repository_dispatch",
          eventRepository: "Effect-TS/effect",
          eventChannel: channel,
          eventRevision: revision,
          repository,
          v3: "",
          v4: "",
          generator,
          ...overrides,
        }),
      ),
    manualPrepare: (e: FakeEnvironment, v3Rev: string, v4Rev: string) =>
      withSnapshot(e, (s) =>
        s.prepare({
          eventName: "workflow_dispatch",
          repository,
          v3: v3Rev,
          v4: v4Rev,
          generator,
        }),
      ),
    restore: (
      e: FakeEnvironment,
      data: string,
      opts: { readonly tag?: string; readonly requireGenerator?: string } = {},
    ) => withSnapshot(e, (s) => s.restore({ repository, data, ...opts })),
  }
})

layer(NodeServices.layer)("Snapshot", (it) => {
  it.effect(
    "packages verified datasets without untarring and enforces revisions, ID and tree safety",
    () =>
      Effect.gen(function* () {
        const { dir, id } = yield* setup
        const data = Path.join(dir, "api-reference")
        const assets = Path.join(dir, "assets")
        writePair(data)

        const tarCalls: Array<ReadonlyArray<string>> = []
        const base = yield* fakeRunner({})
        const runner = Process.CommandRunner.of({
          ...base,
          run: (cmd, args, opts) => {
            if (cmd === "tar") tarCalls.push(args)
            return base.run(cmd, args, opts)
          },
        })
        const github = yield* GitHub.GitHub.make.pipe(
          Effect.provideService(Process.CommandRunner, runner),
        )
        const snapshot = yield* Snapshot.Snapshot.make.pipe(
          Effect.provideService(Process.CommandRunner, runner),
          Effect.provideService(GitHub.GitHub, github),
        )

        const input = {
          data,
          output: assets,
          v3,
          v4,
          generator,
          websiteRevision,
          expectedId: id,
        }
        assert.equal(yield* snapshot.package(input), id)
        assert.lengthOf(tarCalls, 1)
        assert.equal(tarCalls[0][0], "-czf")

        const manifest = JSON.parse(
          Fs.readFileSync(Path.join(assets, "manifest.json"), "utf8"),
        )
        assert.equal(manifest.snapshotId, id)
        assert.equal(manifest.channels.v3.release, "3.1.0")
        assert.equal(manifest.channels.v4.release, "4.1.0")
        const sha = Crypto.createHash("sha256")
          .update(Fs.readFileSync(Path.join(assets, "api-reference.tar.gz")))
          .digest("hex")
        assert.equal(
          Fs.readFileSync(Path.join(assets, "api-reference.sha256"), "utf8"),
          `${sha}  api-reference.tar.gz\n`,
        )

        const mismatched = Path.join(dir, "mismatch", "api-reference")
        writePair(mismatched, v3, nextV3)
        const linked = Path.join(dir, "linked", "api-reference")
        writePair(linked)
        Fs.symlinkSync("manifest.json", Path.join(linked, "v4", "module.json"))

        for (const [pattern, overrides] of [
          [/ID changed before packaging/, { expectedId: "0".repeat(64) }],
          [/--data must identify an api-reference directory/, { data: dir }],
          [/revision mismatch for v4/, { data: mismatched }],
          [/SymbolicLink/, { data: linked }],
        ] as const) {
          yield* failure(
            pattern,
            snapshot.package({
              ...input,
              output: Path.join(dir, "rejected"),
              ...overrides,
            }),
          )
        }
      }),
  )

  it.effect(
    "verifies packaged assets, expected ID, release tags and release states before publishing",
    () =>
      Effect.gen(function* () {
        const { dir, log, id, tag, baseEnv, readLog, clearLog } = yield* setup
        const assets = yield* packageAssets(dir, id)
        const publish = (
          e: FakeEnvironment,
          overrides: Partial<Snapshot.PublishInput> = {},
        ) =>
          withSnapshot(e, (s) =>
            s.publish({
              repository,
              assets,
              v3,
              v4,
              generator,
              expectedId: id,
              ...overrides,
            }),
          )

        const tamperedArchive = Path.join(dir, "tampered-archive")
        Fs.cpSync(assets, tamperedArchive, { recursive: true })
        Fs.appendFileSync(
          Path.join(tamperedArchive, "api-reference.tar.gz"),
          "x",
        )

        const tamperedManifest = Path.join(dir, "tampered-manifest")
        Fs.cpSync(assets, tamperedManifest, { recursive: true })
        const manifestFile = Path.join(tamperedManifest, "manifest.json")
        const bad = JSON.parse(Fs.readFileSync(manifestFile, "utf8"))
        bad.channels.v4.release = "4.9.9"
        Fs.writeFileSync(manifestFile, JSON.stringify(bad))

        const unverifiedId = snapshotIdFor(nextV3, v4)
        const unverified = yield* packageAssets(
          Path.join(dir, "unverified"),
          unverifiedId,
          nextV3,
        )

        for (const [pattern, overrides] of [
          [/ID changed before publishing/, { expectedId: "0".repeat(64) }],
          [/checksum mismatch/, { assets: tamperedArchive }],
          [/Release mismatch for v4/, { assets: tamperedManifest }],
          [
            /InvalidReleaseTag/,
            { assets: unverified, v3: nextV3, expectedId: unverifiedId },
          ],
        ] as const) {
          yield* failure(pattern, publish(baseEnv, overrides))
        }
        assert.isFalse(Fs.existsSync(log))

        yield* failure(
          /is a prerelease/,
          publish({ ...baseEnv, GH_RELEASE_STATE: state(false, true) }),
        )
        assert.equal(
          yield* publish({ ...baseEnv, GH_RELEASE_STATE: state(true, false) }),
          tag,
        )
        const calls = readLog()
        for (const verb of ["delete", "create", "upload", "edit"]) {
          assert.match(calls, new RegExp(`release ${verb} ${tag}`))
        }
        clearLog()
        assert.equal(
          yield* publish({ ...baseEnv, GH_RELEASE_STATE: published }),
          tag,
        )
        assert.notMatch(readLog(), /release (create|upload)/)
      }),
  )

  it.effect(
    "verifies snapshots on restore, handles generator mismatch and guards target paths",
    () =>
      Effect.gen(function* () {
        const { dir, id, tag, baseEnv, readLog, restore } = yield* setup
        const assets = yield* packageAssets(dir, id)
        // GH_DEPLOYMENTS_FAIL proves explicit --tag never reads the marker.
        const env: FakeEnvironment = {
          ...baseEnv,
          GH_ASSETS: assets,
          GH_RELEASE_STATE: published,
          GH_DEPLOYMENTS_FAIL: "1",
        }
        const parent = Path.join(dir, "web", ".data")
        const target = Path.join(parent, "api-reference")
        Fs.mkdirSync(Path.join(target, "v3"), { recursive: true })
        Fs.writeFileSync(Path.join(target, "v3", "stale.json"), "{}")

        assert.deepEqual(
          yield* restore(env, target, {
            tag,
            requireGenerator: "f".repeat(64),
          }),
          { restored: false, tag },
        )
        assert.notMatch(readLog(), /api-reference\.tar\.gz/)
        assert.isTrue(Fs.existsSync(Path.join(target, "v3", "stale.json")))

        assert.deepEqual(
          yield* restore(env, target, { tag, requireGenerator: generator }),
          { restored: true, tag },
        )
        assert.isFalse(Fs.existsSync(Path.join(target, "v3", "stale.json")))
        assert.isTrue(Fs.existsSync(Path.join(target, "v4", "manifest.json")))
        assert.deepEqual(Fs.readdirSync(parent), ["api-reference"])
        assert.notMatch(readLog(), /deployments/)

        const tampered = Path.join(dir, "tampered")
        Fs.cpSync(assets, tampered, { recursive: true })
        Fs.appendFileSync(Path.join(tampered, "api-reference.tar.gz"), "x")

        for (const [pattern, e, opts] of [
          [/checksum mismatch/, { ...env, GH_ASSETS: tampered }, { tag }],
          [
            /does not match its release tag/,
            env,
            { tag: "api-reference-" + "0".repeat(64) },
          ],
          [
            /published, non-prerelease/,
            { ...env, GH_RELEASE_STATE: state(false, true) },
            { tag },
          ],
          [/Invalid --tag/, env, { tag: "latest" }],
          [/require-generator/, env, { tag, requireGenerator: "main" }],
        ] as const) {
          yield* failure(pattern, restore(e, target, opts))
          assert.isTrue(Fs.existsSync(Path.join(target, "v3", "manifest.json")))
        }

        const unrelated = Path.join(dir, "project")
        Fs.mkdirSync(Path.join(unrelated, "v4"), { recursive: true })
        Fs.writeFileSync(Path.join(unrelated, "package.json"), "{}")
        for (const [bad, pattern] of [
          [unrelated, /unexpected entries package\.json/],
          [".", /contains the working directory/],
          [Path.dirname(process.cwd()), /contains the working directory/],
        ] as const) {
          yield* failure(pattern, restore(env, bad, { tag }))
        }
        assert.deepEqual(Fs.readdirSync(unrelated).sort(), [
          "package.json",
          "v4",
        ])
        assert.deepEqual(Fs.readdirSync(Path.join(unrelated, "v4")), [])
      }),
  )

  it.effect(
    "prepares manual and dispatched snapshots with bootstrap protection and single marker read",
    () =>
      Effect.gen(function* () {
        const {
          env,
          tag,
          nextTag,
          readLog,
          clearLog,
          deploymentReads,
          record,
          dispatch,
          manualPrepare,
        } = yield* setup
        const once = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            clearLog()
            const result = yield* effect
            assert.equal(deploymentReads(), 1)
            return result
          })

        // 1. First publication (source=none): manual allowed, single-channel dispatch refused.
        assert.deepInclude<object>(
          yield* once(
            manualPrepare(
              { ...env, GH_RELEASES: "[]", GH_RELEASE_STATE: undefined },
              v3,
              v4,
            ),
          ),
          { activeSource: "none", published: false, base: undefined },
        )
        yield* failure(
          /No published API reference snapshot is available/,
          dispatch(
            { ...env, GH_DEPLOYMENTS: undefined, GH_RELEASES: "[]" },
            "v3",
            nextV3,
          ),
        )

        // 2. Pre-marker releases (source=latest): new releases refused, pins and replays allowed.
        const latestOnly: FakeEnvironment = {
          ...env,
          GH_RELEASE_STATES: JSON.stringify({
            [tag]: published,
            [nextTag]: published,
          }),
        }
        const guidance =
          /Run Production Deployment on main once.*gh workflow run production\.yml --ref main/
        for (const attempt of [
          manualPrepare(latestOnly, v3, nextV4),
          dispatch(latestOnly, "v4", nextV4),
        ]) {
          yield* once(failure(guidance, attempt))
        }
        for (const [attempt, expected] of [
          [
            manualPrepare(latestOnly, v3, v4),
            { activeSource: "latest", published: true, base: undefined },
          ],
          [
            dispatch(latestOnly, "v3", nextV3),
            { activeSource: "latest", published: true, base: nextTag },
          ],
        ] as const) {
          assert.deepInclude<object>(yield* once(attempt), expected)
        }

        // 3. Recorded marker (source=marker): new manual and forward dispatches allowed.
        yield* record(env, tag)
        assert.deepInclude<object>(
          yield* once(manualPrepare(latestOnly, v3, nextV4)),
          { activeSource: "marker", published: false, base: undefined },
        )
        assert.notMatch(readLog(), /releases\?per_page/)

        const dispatchV3 = (comparison: string, revision = nextV3) =>
          dispatch(
            {
              ...env,
              GH_COMPARISON: comparison,
              GH_RELEASE_STATES: JSON.stringify({ [tag]: published }),
            },
            "v3",
            revision,
          )
        assert.deepInclude<object>(yield* dispatchV3("ahead"), {
          v3: nextV3,
          v4,
          published: false,
          base: tag,
          activeSource: "marker",
        })
        yield* failure(/Refusing to move v3/, dispatchV3("behind"))
        // Replay succeeds without checking git compare.
        assert.deepInclude<object>(yield* dispatchV3("behind", v3), {
          v3,
          v4,
          published: true,
          base: tag,
          activeSource: "marker",
        })
        for (const [pattern, overrides] of [
          [/Effect-TS\/effect/, { eventRepository: "other/effect" }],
          [/must be v3 or v4/, { eventChannel: "v2" }],
        ] as const) {
          yield* failure(pattern, dispatch(env, "v3", nextV3, overrides))
        }

        // 4. Unreadable markers fail closed.
        yield* failure(
          /Unable to read the active/,
          manualPrepare({ ...latestOnly, GH_DEPLOYMENTS_FAIL: "1" }, v3, v4),
        )
      }),
  )

  it.effect(
    "tracks active snapshots across latest fallback, marker recording, rollback and allowEmpty",
    () =>
      Effect.gen(function* () {
        const {
          dir,
          deployments,
          env,
          id,
          tag,
          nextId,
          nextTag,
          readLog,
          clearLog,
          record,
          active,
          dispatch,
          restore,
        } = yield* setup
        const statuses = deployments + ".statuses"
        const empty = { ...env, GH_RELEASES: "[]" }
        const restoreAuto = (assets: string, name: string) =>
          restore(
            { ...env, GH_MANIFESTS: undefined, GH_ASSETS: assets },
            Path.join(dir, name, "api-reference"),
          )

        // Before any marker: falls back to latest; allowEmpty returns none only when empty.
        assert.deepEqual<object>(yield* active(env), {
          tag: nextTag,
          source: "latest",
          websiteRevision: undefined,
        })
        const nextAssets = yield* packageAssets(
          Path.join(dir, "next"),
          nextId,
          nextV3,
        )
        assert.deepEqual(yield* restoreAuto(nextAssets, "latest"), {
          restored: true,
          tag: nextTag,
        })
        assert.deepEqual<object>(yield* active(empty, true), {
          tag: "",
          source: "none",
          websiteRevision: undefined,
        })
        yield* failure(
          /No valid published API reference snapshot/,
          active(empty),
        )
        yield* failure(
          /No valid published API reference snapshot/,
          restore(empty, Path.join(dir, "empty", "api-reference")),
        )

        // Recording a marker writes deployment + status without listing deployments.
        clearLog()
        assert.equal(yield* record(env, tag), tag)
        assert.notMatch(readLog(), /deployments\?/)
        assert.deepInclude(
          JSON.parse(Fs.readFileSync(deployments, "utf8"))[0],
          {
            ref: websiteRevision,
            task: "api-reference-active",
            environment: "Production",
            auto_merge: false,
            required_contexts: [],
            payload: { schemaVersion: 1, tag, websiteRevision },
          },
        )
        assert.deepEqual(JSON.parse(Fs.readFileSync(statuses, "utf8").trim()), {
          id: 100,
          state: "success",
          auto_inactive: false,
          description: `API reference ${tag}`,
        })
        // Marker wins even when releases disappear, and restore picks it over newer nextTag.
        assert.deepEqual<object>(yield* active(empty, true), {
          tag,
          source: "marker",
          websiteRevision,
        })
        assert.deepEqual(
          yield* restoreAuto(yield* packageAssets(dir, id), "marker"),
          { restored: true, tag },
        )

        // Rollback moves active and dispatch pairing back without listing releases.
        yield* record(env, nextTag)
        assert.equal((yield* dispatch(env, "v4", nextV4)).v3, nextV3)
        const rollbackRev = "9".repeat(40)
        yield* record(env, tag, rollbackRev)
        assert.deepEqual<object>(yield* active(env), {
          tag,
          source: "marker",
          websiteRevision: rollbackRev,
        })
        clearLog()
        assert.deepInclude<object>(yield* dispatch(env, "v4", nextV4), {
          v3,
          v4: nextV4,
          base: tag,
          activeSource: "marker",
        })
        assert.notMatch(readLog(), /releases\?per_page/)

        // Status failure keeps the marker and only warns.
        Fs.rmSync(statuses)
        const warnedRev = "8".repeat(40)
        assert.equal(
          yield* record({ ...env, GH_STATUSES_FAIL: "1" }, tag, warnedRev),
          tag,
        )
        const warnings = (yield* TestConsole.errorLines).join("\n")
        assert.match(
          warnings,
          /Warning: .*marker 103 .*could not mark it successful/,
        )
        assert.match(warnings, /HTTP 502/)
        assert.isFalse(Fs.existsSync(statuses))
        assert.equal((yield* active(env)).websiteRevision, warnedRev)
      }),
  )

  it.effect(
    "validates marker recording inputs and creation responses before writing statuses",
    () =>
      Effect.gen(function* () {
        const { deployments, env, tag, nextTag, record } = yield* setup
        const { GH_RELEASE_STATE: _, ...unpublished } = env
        const manifests = JSON.parse(env.GH_MANIFESTS!)

        for (const [pattern, e, t, rev] of [
          [/published, non-prerelease/, unpublished, tag, websiteRevision],
          [
            /does not match its release tag/,
            {
              ...env,
              GH_MANIFESTS: JSON.stringify({ [tag]: manifests[nextTag] }),
            },
            tag,
            websiteRevision,
          ],
          [/Invalid --tag/, env, "latest", websiteRevision],
          [/Invalid --tag/, env, nextTag + "\nx=y", websiteRevision],
          [/website-revision/, env, tag, "main"],
        ] as const) {
          yield* failure(pattern, record(e, t, rev))
        }
        assert.isFalse(Fs.existsSync(deployments))

        const baseCreated = {
          id: 102,
          sha: websiteRevision,
          task: GitHub.ActiveTask,
          environment: GitHub.ActiveEnvironment,
          payload: { schemaVersion: 1, tag, websiteRevision },
        }
        const created = (overrides: object) =>
          JSON.stringify({ ...baseCreated, ...overrides })
        const payload = (overrides: object) =>
          created({ payload: { ...baseCreated.payload, ...overrides } })

        for (const [pattern, raw] of [
          [/invalid deployment/, "{}"],
          [/invalid deployment/, '{"id":"102"}'],
          [/invalid deployment/, '{"id":0}'],
          [/invalid deployment/, '{"id":-1}'],
          [/invalid deployment/, "not json"],
          [/invalid deployment/, created({ task: "deploy" })],
          [/invalid deployment/, created({ environment: "Preview" })],
          [/invalid deployment/, payload({ schemaVersion: 2 })],
          [/does not match/, payload({ tag: nextTag })],
          [/does not match/, created({ sha: "9".repeat(40) })],
          [/does not match/, payload({ websiteRevision: "9".repeat(40) })],
        ] as const) {
          yield* failure(
            pattern,
            record({ ...env, GH_DEPLOYMENT_CREATED: raw }, tag),
          )
        }
        assert.isFalse(Fs.existsSync(deployments + ".statuses"))
      }),
  )

  it.effect(
    "paginates markers and releases and fails closed on malformed or unavailable data",
    () =>
      Effect.gen(function* () {
        const {
          dir,
          deployments,
          env,
          tag,
          nextTag,
          readLog,
          record,
          active,
          dispatch,
          restore,
        } = yield* setup
        const restoreActive = (e: FakeEnvironment) =>
          restore(e, Path.join(dir, "restored", "api-reference"))

        // Multi-page markers: newest ID wins regardless of page or list order.
        yield* record(env, nextTag)
        yield* record(env, tag, "9".repeat(40))
        const pagedMarkers = { ...env, GH_DEPLOYMENTS_PAGE_SIZE: "1" }
        const newest = {
          tag,
          source: "marker",
          websiteRevision: "9".repeat(40),
        }
        assert.deepEqual<object>(yield* active(pagedMarkers), newest)
        const [older, newer] = JSON.parse(Fs.readFileSync(deployments, "utf8"))
        Fs.writeFileSync(deployments, JSON.stringify([newer, older]))
        assert.deepEqual<object>(yield* active(pagedMarkers), newest)
        assert.match(
          readLog(),
          /^api --paginate --slurp repos\/effect-ts\/website\/deployments\?/m,
        )

        // Malformed newest marker fails closed across active, allowEmpty, restore and dispatch.
        for (const bad of [
          { ...newer, id: 999, payload: { ...newer.payload, tag: "latest" } },
          { ...newer, id: 999, payload: "{}" },
          { ...newer, id: 999, sha: "1".repeat(40) },
          { ...newer, id: 999, task: "deploy" },
        ]) {
          Fs.writeFileSync(deployments, JSON.stringify([bad, newer]))
          for (const check of [
            active(env),
            active({ ...env, GH_RELEASES: "[]" }, true),
            restoreActive(env),
            dispatch(env, "v4", nextV4),
          ]) {
            yield* failure(/active API reference snapshot marker/i, check)
          }
        }
        Fs.writeFileSync(deployments, "{")
        yield* failure(
          /active API reference snapshot marker/i,
          restoreActive(env),
        )
        for (const pages of [
          JSON.stringify([[older], { id: 999 }]),
          JSON.stringify([[older], [{ id: "999" }]]),
          JSON.stringify([older, newer]),
          "{}",
        ]) {
          yield* failure(
            /active API reference snapshot marker/i,
            active({ ...env, GH_DEPLOYMENT_PAGES: pages }, true),
          )
        }
        for (const check of [
          restoreActive({ ...env, GH_DEPLOYMENTS_FAIL: "1" }),
          active({ ...env, GH_RELEASES: "[]", GH_DEPLOYMENTS_FAIL: "1" }, true),
        ]) {
          yield* failure(/Unable to read the active/, check)
        }

        // Multi-page releases: skips drafts/prereleases/non-snapshots, picks newest published_at.
        const noMarker = { ...env, GH_DEPLOYMENTS: undefined }
        const pagedReleases = (items: ReadonlyArray<unknown>) => ({
          ...noMarker,
          GH_RELEASES: JSON.stringify(items),
          GH_RELEASES_PAGE_SIZE: "1",
        })
        const r = releaseItem
        const r1 = r(tag, "2026-08-21T00:00:00Z")
        const r2 = r(nextTag, "2026-08-22T00:00:00Z")
        assert.deepEqual<object>(
          yield* active(
            pagedReleases([
              r(nextTag, "2026-08-23T00:00:00Z", { draft: true }),
              r(nextTag, "2026-08-23T00:00:00Z", { prerelease: true }),
              r("v1.0.0", "2026-08-23T00:00:00Z"),
              r1,
            ]),
            true,
          ),
          { tag, source: "latest", websiteRevision: undefined },
        )
        assert.match(
          readLog(),
          /^api --paginate --slurp repos\/effect-ts\/website\/releases\?/m,
        )
        for (const pair of [
          [r2, r1],
          [r1, r2],
        ]) {
          assert.equal((yield* active(pagedReleases(pair), true)).tag, nextTag)
        }
        assert.deepEqual<object>(
          yield* active({ ...noMarker, GH_RELEASE_PAGES: "[[]]" }, true),
          { tag: "", source: "none", websiteRevision: undefined },
        )
        yield* failure(
          /Unable to (read the active|list releases)/,
          active({ ...noMarker, GH_RELEASES_FAIL: "1" }, true),
        )
        for (const pages of [
          [[r1], {}],
          [[r1], [{ ...r1, published_at: 1 }]],
          [r1],
        ]) {
          yield* failure(
            /invalid release list/,
            active(
              { ...noMarker, GH_RELEASE_PAGES: JSON.stringify(pages) },
              true,
            ),
          )
        }
      }),
  )

  it.effect(
    "resolves archive targets from the marker the run recorded and the one before it",
    () =>
      Effect.gen(function* () {
        const { deployments, baseEnv } = yield* setup
        // a: 3.1.0 and 4.1.0. b moves v4 to 4.2.0. c then moves v3 forward
        // and v4 back to 4.1.0.
        const ids = {
          a: snapshotIdFor(v3, v4),
          b: snapshotIdFor(v3, nextV4),
          c: snapshotIdFor(nextV3, v4),
        }
        const [a, b, c] = Object.values(ids).map((id) => `api-reference-${id}`)
        const manifests = (overrides: Record<string, string> = {}) =>
          JSON.stringify({
            [a]: publishedManifest(ids.a, v3, {
              releases: { v3: "3.1.0", v4: "4.1.0" },
            }),
            [b]: publishedManifest(ids.b, v3, {
              v4: nextV4,
              releases: { v3: "3.1.0", v4: "4.2.0" },
            }),
            [c]: publishedManifest(ids.c, nextV3, {
              releases: { v3: "3.2.0", v4: "4.1.0" },
            }),
            ...overrides,
          })
        const env: FakeEnvironment = {
          ...baseEnv,
          GH_DEPLOYMENTS: deployments,
          GH_RELEASE_STATE: published,
          GH_MANIFESTS: manifests(),
        }
        const record = (tag: string, rev: string = websiteRevision) =>
          withSnapshot(env, (s) =>
            s.recordActive({ repository, tag, websiteRevision: rev }),
          )
        const targets = (
          tag: string,
          eventName = "workflow_dispatch",
          eventChannel?: string,
          e: FakeEnvironment = env,
          rev: string = websiteRevision,
          productionResult = "success",
        ) =>
          withSnapshot(e, (s) =>
            s.archiveTargets({
              repository,
              tag,
              websiteRevision: rev,
              eventName,
              eventChannel,
              productionResult,
            }),
          )
        const none = { v3: undefined, v4: undefined }
        const failed = (tag: string, rev: string = websiteRevision) =>
          targets(tag, "workflow_dispatch", undefined, env, rev, "failure")

        // Without a marker matching the run, nothing can be resolved. A
        // failed production call that recorded nothing archives nothing.
        yield* failure(/active marker does not name/, targets(a))
        assert.deepEqual(yield* failed(a), {
          recorded: false,
          previous: "",
          ...none,
        })
        yield* failure(
          /--production-result must be success or failure/,
          targets(a, "workflow_dispatch", undefined, env, websiteRevision, ""),
        )

        // The first publication replaced nothing.
        yield* record(a)
        assert.deepEqual(yield* targets(a), {
          recorded: true,
          previous: "",
          ...none,
        })

        // b changed only v4. A dispatch looks only at its own channel.
        yield* record(b)
        const v4Moved = {
          recorded: true,
          previous: a,
          v3: undefined,
          v4: "4.1.0",
        }
        assert.deepEqual(yield* targets(b), v4Moved)
        assert.deepEqual(
          yield* targets(b, "repository_dispatch", "v4"),
          v4Moved,
        )
        assert.deepEqual(yield* targets(b, "repository_dispatch", "v3"), {
          recorded: true,
          previous: a,
          ...none,
        })
        // Production failed after recording b, for example in the search
        // sync. The marker decides, so b still archives what it replaced.
        assert.deepEqual(yield* failed(b), v4Moved)
        // A failed call whose snapshot was recorded before a newer marker
        // landed fails, so its archives are never skipped silently.
        yield* failure(/active marker does not name/, failed(a))
        // One that never recorded its snapshot at its revision archives
        // nothing.
        assert.deepEqual(yield* failed(b, "9".repeat(40)), {
          recorded: false,
          previous: "",
          ...none,
        })
        // A manifest published before releases were recorded has none. A
        // channel at the same revision is unchanged whatever it records; one
        // that moved cannot name the release to archive.
        const legacy = (releases: { v4?: string } = {}) => ({
          ...env,
          GH_MANIFESTS: manifests({
            [a]: publishedManifest(ids.a, v3, { releases }),
          }),
        })
        assert.deepEqual(
          yield* targets(
            b,
            "workflow_dispatch",
            undefined,
            legacy({ v4: "4.1.0" }),
          ),
          v4Moved,
        )
        assert.deepEqual(
          yield* targets(b, "repository_dispatch", "v3", legacy()),
          { recorded: true, previous: a, ...none },
        )
        yield* failure(
          /records no valid v4 release/,
          targets(b, "workflow_dispatch", undefined, legacy()),
        )
        // A rerun that records b again still replaced a.
        yield* record(b)
        assert.deepEqual(yield* targets(b), v4Moved)

        // The marker must name exactly this run's snapshot and revision.
        yield* failure(/active marker does not name/, targets(a))
        yield* failure(
          /active marker does not name/,
          targets(b, "workflow_dispatch", undefined, env, "9".repeat(40)),
        )

        // A manual run archives every changed channel, rollbacks included.
        yield* record(c)
        assert.deepEqual(yield* targets(c), {
          recorded: true,
          previous: b,
          v3: "3.1.0",
          v4: "4.2.0",
        })
        assert.deepEqual(yield* targets(c, "repository_dispatch", "v3"), {
          recorded: true,
          previous: b,
          v3: "3.1.0",
          v4: undefined,
        })

        // Only exact releases of the channel, never the one still served.
        for (const [release, pattern] of [
          [undefined, /records no valid v3 release/],
          ["4.0.0", /records no valid v3 release/],
          ["3.1.0\ninjected=true", /records no valid v3 release/],
          ["3.2.0", /kept release 3\.2\.0/],
        ] as const) {
          const bad = manifests({
            [b]: publishedManifest(ids.b, v3, {
              v4: nextV4,
              releases: { v3: release, v4: "4.2.0" },
            }),
          })
          yield* failure(
            pattern,
            targets(c, "workflow_dispatch", undefined, {
              ...env,
              GH_MANIFESTS: bad,
            }),
          )
        }

        // Malformed inputs.
        yield* failure(
          /channel must be v3 or v4/,
          targets(c, "repository_dispatch"),
        )
        yield* failure(/--event-name/, targets(c, "push"))
        yield* failure(/Invalid --tag/, targets("latest"))

        // Markers down to the previous snapshot must be well formed; older
        // ones are not read.
        const stored = JSON.parse(Fs.readFileSync(deployments, "utf8"))
        const newest = stored.at(-1)
        const malformed = { ...newest, id: 1, payload: "{}" }
        Fs.writeFileSync(deployments, JSON.stringify([malformed, ...stored]))
        assert.equal((yield* targets(c)).previous, b)
        Fs.writeFileSync(
          deployments,
          JSON.stringify([
            ...stored,
            { ...malformed, id: 998 },
            { ...newest, id: 999 },
          ]),
        )
        yield* failure(/active API reference snapshot marker/i, targets(c))
      }),
  )

  it.effect("refuses outputs that span lines", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* Snapshot.formatOutputs({
          release: "4.1.0",
          published: false,
          tag: undefined,
        }),
        "release=4.1.0\npublished=false\ntag=\n",
      )
      for (const release of ["4.1.0\ninjected=true", "4.1.0\rinjected=true"]) {
        const error = yield* Effect.flip(
          Snapshot.formatOutputs({ "v4-release": release }),
        )
        assert.match(error.message, /v4-release must be a single line/)
      }
    }),
  )
})
