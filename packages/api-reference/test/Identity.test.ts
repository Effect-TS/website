import * as Domain from "@website/domain/ApiReference"
import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { GitRevision } from "@website/domain/ApiReferenceSnapshot"
import { Manifest, releaseChannels } from "../src/Dataset.ts"
import { GitHub } from "../src/GitHub.ts"
import * as Process from "../src/Process.ts"

const revision = GitRevision.make("a".repeat(40))
const release = "4.2.1"
const pkg = {
  name: "effect",
  version: release,
  slug: "effect",
  description: "Core",
  npmUrl: "",
  source: { directory: "packages/effect" },
  modules: [{ path: "Array", digest: "c".repeat(64) }],
}
const v4 = {
  revision,
  release,
  repository: Domain.EffectRepository,
  packages: [pkg],
}
const source = {
  fileName: "packages/effect/src/Array.ts",
  line: 17,
  character: 5,
}
const blob = "https://github.com/Effect-TS/effect/blob/" + revision + "/"

it("uses structured source positions and preserves third-party URLs", () => {
  const ref = Domain.firstSource([{ ...source, url: blob + "old/path.ts#L1" }])
  assert.deepEqual(ref.location, {
    path: source.fileName,
    line: 17,
    character: 5,
  })
  assert.equal(
    Domain.sourceUrl(revision, ref.location!),
    blob + source.fileName + "#L17",
  )
  const url = "https://example.org/source/Array.ts"
  assert.deepEqual(Domain.firstSource([{ ...source, url }]), { sourceUrl: url })
  assert.equal(Domain.firstSource([source]).location?.line, 17)
  assert.equal(
    Domain.sourceUrl(revision, { ...source, path: "a b/#code.ts" }),
    blob + "a%20b/%23code.ts#L17",
  )
})
it("accepts legacy source URLs without trusting path escapes or unsafe protocols", () => {
  const legacy = (url: string) =>
    Domain.firstSource([{ ...source, fileName: undefined, url }])
  assert.equal(legacy(blob + "Array.ts#L2").location?.line, 2)
  for (const url of [
    blob + "%ff#L2",
    blob + "..%2Fprivate#L1",
    "javascript:alert(1)",
  ]) {
    assert.deepEqual(legacy(url), { sourceUrl: undefined })
  }
  assert.equal(
    Domain.firstSource([{ ...source, fileName: "../private" }]).location,
    undefined,
  )
})

it("validates raw snapshot and compiled channel identity", () => {
  const raw = {
    ...v4,
    channel: "v4",
    datasetSchemaVersion: 1,
    typedocVersion: "0.28.20",
    typedocSchemaVersion: "2.0",
    packages: [{ ...pkg, manifest: "effect/manifest.json" }],
  }
  const valid = Schema.is(Domain.ApiReferenceDatasetManifest)
  assert.isTrue(valid(raw))
  for (const change of [
    { revision: "HEAD" },
    { channel: "v3" },
    { release: "4.2.0" },
    { packages: [...raw.packages, ...raw.packages] },
    {
      packages: [
        ...raw.packages,
        { ...pkg, name: "@effect/effect", manifest: "other/manifest.json" },
      ],
    },
    { packages: [{ ...pkg, manifest: "../manifest.json" }] },
  ]) {
    assert.isFalse(valid({ ...raw, ...change }))
  }
  const accepts = (channel: unknown) =>
    Schema.is(Manifest)({ format: 3, channels: { v4: channel } })
  assert.isTrue(accepts(v4))
  assert.isFalse(accepts({ ...v4, revision: "main" }))
  assert.isFalse(accepts({ ...v4, packages: [pkg, pkg] }))
  assert.isFalse(
    accepts({
      ...v4,
      packages: [{ ...pkg, modules: [...pkg.modules, ...pkg.modules] }],
    }),
  )
  assert.isFalse(
    accepts({
      ...v4,
      packages: [
        { ...pkg, modules: [{ ...pkg.modules[0], path: "../other" }] },
      ],
    }),
  )
})

it.effect(
  "allows a package-only development build without selecting a release",
  () =>
    Effect.gen(function* () {
      const partial = yield* Schema.decodeUnknownEffect(Manifest)({
        format: 3,
        channels: {
          v4: {
            ...v4,
            release: undefined,
            packages: [{ ...pkg, name: "@effect/platform", slug: "platform" }],
          },
        },
      })
      assert.equal(
        (yield* Effect.flip(releaseChannels(partial, release)))._tag,
        "ReleaseMismatch",
      )
    }),
)

it.effect(
  "requires the peeled commit for annotated tags and exact matches for lightweight tags",
  () =>
    Effect.gen(function* () {
      const tag = "refs/tags/effect@" + release
      const other = "b".repeat(40)
      const check = (stdout: string | Process.ProcessError) =>
        GitHub.make.pipe(
          Effect.flatMap((github) =>
            github.verifyReleaseTag("v4", release, revision),
          ),
          Effect.provideService(Process.CommandRunner, {
            run: () =>
              typeof stdout === "string"
                ? Effect.succeed(stdout)
                : Effect.fail(stdout),
            execute: () => Effect.die("Unexpected execute"),
            inherit: () => Effect.die("Unexpected inherit"),
          }),
        )
      yield* check(revision + "\t" + tag + "^{}\r\n" + other + "\t" + tag)
      yield* check(revision + "\t" + tag + "\n")
      yield* check(other + "\t" + tag + "\n" + revision + "\t" + tag + "^{}\n")
      const failure = new Process.ProcessError({
        command: "git",
        exitCode: 128,
        stderr: "unreachable",
      })
      const error = yield* Effect.flip(check(failure))
      assert.equal(error._tag, "GitHubError")
      assert.equal(error.cause, failure)
      for (const stdout of [
        "",
        revision + "\t" + tag + ".1\n",
        revision + "\t" + tag + "\n" + other + "\t" + tag + "^{}\n",
      ]) {
        assert.equal(
          (yield* Effect.flip(check(stdout)))._tag,
          "InvalidReleaseTag",
        )
      }
    }),
)

it("requires canonical snapshot paths and package exports", () => {
  const valid = Schema.is(Domain.SnapshotPath)
  for (const path of [
    "../x",
    "./x",
    "x/../y",
    "x//y",
    "/x",
    "C:/x",
    "x\\y",
    "x\0y",
  ]) {
    assert.isFalse(valid(path))
  }
  assert.isTrue(valid("unstable/http/HttpClient.json"))
  assert.isTrue(valid("..name.json"))
  for (const value of ["Array", "./", "./../x", "./a#b", ".//x"]) {
    assert.isFalse(Schema.is(Domain.ModuleExport)(value))
  }
})

it("checks normalized paths and barrel relationships in the package manifest", () => {
  const barrel = { export: "./unstable", source: "src/unstable.ts" }
  const entry = {
    export: "./unstable/Array",
    source: "src/Array.ts",
    json: "Array.json",
    sha256: "a".repeat(64),
    barrel: barrel.export,
  }
  const raw = {
    ...pkg,
    schemaVersion: 3,
    revision,
    channel: "v4",
    npmUrl: "https://npmjs.com",
    sourceUrl: "https://example.org",
    barrels: [barrel],
    modules: [entry],
  }
  const valid = Schema.is(Domain.ApiReferencePackageManifest)
  assert.isTrue(valid(raw))
  for (const change of [
    { barrels: [] },
    { barrels: [barrel, barrel] },
    { modules: [entry, entry] },
    {
      modules: [
        { ...entry, export: "." },
        { ...entry, export: "./index" },
      ],
    },
    { modules: [{ ...entry, json: "/Array.json" }] },
  ]) {
    assert.isFalse(valid({ ...raw, ...change }))
  }
})
