import { afterEach, assert, test, vi } from "vite-plus/test"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { AlchemyContext } from "alchemy/AlchemyContext"
import { provideFreshArtifactStore } from "alchemy/Artifacts"
import { AuthProvidersLive } from "alchemy/Auth"
import * as Interaction from "alchemy/Interaction"
import * as Output from "alchemy/Output"
import { evalStack } from "alchemy/EvalStack"
import { Stage } from "alchemy/Stage"
import * as State from "alchemy/State"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import EffectWebsite from "../../../../alchemy.run.ts"
import {
  PREVIEW_JSON_ARCHIVE_BRANCH,
  PREVIEW_JSON_ARCHIVE_EVENT,
  PREVIEW_JSON_ARCHIVE_PATH,
  resolveAstroJsonArchivesOptIn,
} from "../../src/features/api-reference/preview-json-archive.ts"

const execFileAsync = promisify(execFile)
const DEFAULT_REVISION = "0123456789abcdef0123456789abcdef01234567"

const PREVIEW_URL = "https://preview.example.workers.dev"
const PROTOTYPE_ENV = {
  GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
  GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
  PULL_REQUEST: "1638",
}

// What each upstream resource resolves to when the test evaluates the props
// that depend on it, by logical ID.
const UPSTREAM: Readonly<Record<string, unknown>> = {
  WebsiteWorker: { url: PREVIEW_URL },
  SynchronizePreviewSearch: { hash: { input: "search-hash" } },
  SeedPreviewArchive: { hash: { input: "seed-hash" } },
  PurgePreviewArchive: { hash: { input: "purge-hash" } },
  ApiReference: { bucketName: "effect-website-api-pr-1638" },
  ArchivePurgeSecret: { text: Redacted.make("purge-secret") },
}

const stackGraph = async (
  stage: "prod" | "pr-1638" | "pr-999",
  env: Readonly<Record<string, string | undefined>> = {},
) => {
  for (const [name, value] of Object.entries({
    PULL_REQUEST: stage === "prod" ? undefined : "1638",
    MXBAI_PREVIEW_STORE_ENABLED: String(stage !== "prod"),
    WEBSITE_REVISION: DEFAULT_REVISION,
    MXBAI_API_KEY: "search-key",
    MXBAI_PREVIEW_SEARCH_API_KEY: "preview-search-key",
    MXBAI_VECTOR_STORE_ID: "production-store",
    KV_REST_API_URL: "https://kv.example.com",
    KV_REST_API_TOKEN: "kv-token",
    GITHUB_EVENT_NAME: undefined,
    GITHUB_HEAD_REF: undefined,
    ...env,
  })) {
    vi.stubEnv(name, value)
  }
  const dotAlchemy = await mkdtemp(join(tmpdir(), "preview-stack-"))
  return Effect.runPromise(
    evalStack(
      EffectWebsite,
      (stack) =>
        Effect.gen(function* () {
          const resources = Object.values(stack.resources)
          const byId = new Map(resources.map((r) => [r.LogicalId, r]))
          const upstream = Object.fromEntries(
            resources
              .filter((r) => r.LogicalId in UPSTREAM)
              .map((r) => [r.FQN, UPSTREAM[r.LogicalId]]),
          )
          const evaluate = <A>(value: A) => Output.evaluate(value, upstream)
          const website = byId.get("WebsiteWorker")?.Props
          const seed = byId.get("SeedPreviewArchive")?.Props
          const purge = byId.get("PurgePreviewArchive")?.Props
          return {
            bucket: byId.get("ApiReference")?.Props,
            bucketRemovalPolicy: byId.get("ApiReference")?.RemovalPolicy,
            website,
            websitePurgeSecret: yield* evaluate(
              website?.env?.API_ARCHIVE_PURGE_SECRET,
            ),
            seed,
            seedBucketEnv: yield* evaluate(seed?.env?.PREVIEW_ARCHIVE_BUCKET),
            purge,
            purgeEnv: yield* evaluate(purge?.env),
            commentBody: yield* evaluate(
              byId.get("preview-comment")?.Props.body,
            ),
            graph: new Map(
              resources.map((resource) => [
                resource.LogicalId,
                Object.values(
                  Output.upstreamAny([
                    resource.Props,
                    stack.bindings[resource.FQN] ?? [],
                  ]),
                ).map((upstream) => upstream.LogicalId),
              ]),
            ),
          }
        }),
      { stage },
    ).pipe(
      provideFreshArtifactStore,
      Effect.provideService(AlchemyContext, {
        dotAlchemy,
        updateStateStore: false,
        dev: false,
        adopt: false,
      }),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv(),
      ),
      Effect.provideService(Stage, stage),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          AuthProvidersLive,
          State.inMemoryState(),
          Interaction.layerNonInteractive(),
        ),
      ),
      Effect.ensuring(
        Effect.promise(() => rm(dotAlchemy, { recursive: true, force: true })),
      ),
    ),
  )
}

afterEach(() => {
  vi.unstubAllEnvs()
})

const dependsOn = (
  graph: ReadonlyMap<string, ReadonlyArray<string>>,
  from: string,
  to: string,
): boolean => {
  const seen = new Set<string>()
  const pending = [...(graph.get(from) ?? [])]
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (id === to) return true
    if (seen.has(id)) continue
    seen.add(id)
    pending.push(...(graph.get(id) ?? []))
  }
  return false
}

const assertNoPrototypeArchive = (
  graph: ReadonlyMap<string, ReadonlyArray<string>>,
  website:
    | {
        readonly env?: Record<string, unknown>
        readonly cache?: { readonly crossVersionCache?: boolean }
      }
    | undefined,
) => {
  for (const id of [
    "SeedPreviewArchive",
    "PurgePreviewArchive",
    "ArchivePurgeSecret",
  ]) {
    assert.isFalse(graph.has(id), id)
  }
  assert.isUndefined(website?.env?.API_ARCHIVE_PURGE_SECRET)
  assert.isTrue(website?.cache?.crossVersionCache)
  assert.isUndefined(website?.env?.API_REFERENCE_JSON_ARCHIVES)
  assert.isUndefined(website?.env?.WEBSITE_REVISION)
}

test("a preview builds the website while its search index syncs, and comments only after both", async () => {
  const { graph, website, commentBody } = await stackGraph("pr-1638")

  assertNoPrototypeArchive(graph, website)
  assert.isFalse(graph.has("ApiReference"))
  assert.isUndefined(website?.env?.API_REFERENCE)
  assert.isTrue(dependsOn(graph, "WebsiteWorker", "PreviewSearchStore"))
  assert.isFalse(dependsOn(graph, "WebsiteWorker", "SynchronizePreviewSearch"))
  assert.isTrue(dependsOn(graph, "preview-comment", "WebsiteWorker"))
  assert.isTrue(dependsOn(graph, "preview-comment", "SynchronizePreviewSearch"))
  assert.isString(commentBody)
  assert.notInclude(commentBody, PREVIEW_JSON_ARCHIVE_PATH)
}, 60_000)

test("prototype PR preview creates a disposable R2 bucket, seeds it in parallel, and comments after website, search, and seed", async () => {
  const {
    bucket,
    bucketRemovalPolicy,
    website,
    seed,
    seedBucketEnv,
    commentBody,
    graph,
  } = await stackGraph("pr-1638", PROTOTYPE_ENV)

  assert.include(bucket, {
    name: "effect-website-api-pr-1638",
    forceDestroy: true,
  })
  assert.notEqual(bucketRemovalPolicy, "retain")

  assert.isTrue(dependsOn(graph, "WebsiteWorker", "ApiReference"))
  assert.equal(website?.env?.API_REFERENCE_JSON_ARCHIVES, "true")
  assert.isFalse(website?.cache?.crossVersionCache)
  assert.isUndefined(website?.env?.WEBSITE_REVISION)

  assert.equal(seed?.command, "node apps/web/scripts/seed-preview-archive.ts")
  assert.equal(seedBucketEnv, "effect-website-api-pr-1638")
  assert.isTrue(dependsOn(graph, "SeedPreviewArchive", "ApiReference"))
  assert.isFalse(dependsOn(graph, "WebsiteWorker", "SeedPreviewArchive"))
  assert.isFalse(dependsOn(graph, "SeedPreviewArchive", "WebsiteWorker"))

  const memoInclude = seed?.memo?.include ?? []
  for (const path of [
    "apps/web/scripts/seed-preview-archive.ts",
    "apps/web/scripts/export-api-archive-lib.ts",
    "apps/web/src/features/api-reference/archive-data.ts",
    "apps/web/src/features/api-reference/preview-json-archive.ts",
  ]) {
    assert.include(memoInclude, path)
  }
  assert.notInclude(memoInclude, "apps/web/src/**")
  assert.notInclude(memoInclude, "apps/web/src/features/api-reference/**")

  assert.isTrue(dependsOn(graph, "preview-comment", "WebsiteWorker"))
  assert.isTrue(dependsOn(graph, "preview-comment", "SynchronizePreviewSearch"))
  assert.isTrue(dependsOn(graph, "preview-comment", "SeedPreviewArchive"))
  assert.include(commentBody, `${PREVIEW_URL}${PREVIEW_JSON_ARCHIVE_PATH}`)
}, 60_000)

test("prototype PR preview comment waits for seed even when search overlay is disabled", async () => {
  const { commentBody, graph } = await stackGraph("pr-1638", {
    ...PROTOTYPE_ENV,
    MXBAI_PREVIEW_STORE_ENABLED: "false",
  })

  assert.isFalse(graph.has("SynchronizePreviewSearch"))
  assert.isTrue(dependsOn(graph, "preview-comment", "WebsiteWorker"))
  assert.isTrue(dependsOn(graph, "preview-comment", "SeedPreviewArchive"))
  assert.include(commentBody, `${PREVIEW_URL}${PREVIEW_JSON_ARCHIVE_PATH}`)
}, 60_000)

test("prototype PR preview stays off for a mismatched stage, another event, or an invalid revision", async () => {
  for (const [stage, env] of [
    ["pr-999", PROTOTYPE_ENV],
    ["pr-1638", { ...PROTOTYPE_ENV, GITHUB_EVENT_NAME: "pull_request" }],
    ["pr-1638", { ...PROTOTYPE_ENV, WEBSITE_REVISION: ".." }],
  ] as const) {
    const { graph, website } = await stackGraph(stage, env)
    assert.isFalse(graph.has("ApiReference"))
    assertNoPrototypeArchive(graph, website)
  }
}, 60_000)

test("production binds the stable API reference bucket to the website and never enables prototype preview wiring", async () => {
  const { bucket, bucketRemovalPolicy, website, graph } = await stackGraph(
    "prod",
    {
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
    },
  )
  assert.include(bucket, { name: "effect-website-api-reference" })
  assert.isUndefined(bucket?.forceDestroy)
  assert.equal(bucketRemovalPolicy, "retain")
  assert.isTrue(dependsOn(graph, "WebsiteWorker", "ApiReference"))
  assertNoPrototypeArchive(graph, website)
}, 60_000)

test("prototype PR preview purges archived pages after the website and seed, with a secret shared only with the Worker", async () => {
  const { purge, purgeEnv, websitePurgeSecret, graph } = await stackGraph(
    "pr-1638",
    PROTOTYPE_ENV,
  )

  assert.equal(purge?.command, "node apps/web/scripts/purge-preview-archive.ts")
  assert.isTrue(dependsOn(graph, "PurgePreviewArchive", "WebsiteWorker"))
  assert.isTrue(dependsOn(graph, "PurgePreviewArchive", "SeedPreviewArchive"))
  assert.isTrue(dependsOn(graph, "PurgePreviewArchive", "ArchivePurgeSecret"))
  assert.isTrue(dependsOn(graph, "WebsiteWorker", "ArchivePurgeSecret"))
  assert.isTrue(dependsOn(graph, "preview-comment", "PurgePreviewArchive"))
  assert.isFalse(dependsOn(graph, "SeedPreviewArchive", "ArchivePurgeSecret"))
  assert.isFalse(
    dependsOn(graph, "SynchronizePreviewSearch", "ArchivePurgeSecret"),
  )

  assert.equal(purgeEnv?.PREVIEW_WORKER_URL, PREVIEW_URL)
  assert.equal(purgeEnv?.PREVIEW_ARCHIVE_SEED, "seed-hash")
  for (const secret of [
    purgeEnv?.API_ARCHIVE_PURGE_SECRET,
    websitePurgeSecret,
  ]) {
    assert.isTrue(Redacted.isRedacted(secret))
    assert.equal(Redacted.value(secret as Redacted.Redacted), "purge-secret")
  }

  const memoInclude = purge?.memo?.include ?? []
  for (const path of [
    "apps/web/src/features/api-reference/**",
    "apps/web/src/layouts/**",
    "apps/web/src/styles/**",
    "apps/web/astro.config.ts",
    "apps/web/scripts/purge-preview-archive.ts",
    "packages/api-reference/**",
    "pnpm-lock.yaml",
  ]) {
    assert.include(memoInclude, path)
  }
  assert.notInclude(memoInclude, "apps/web/src/**")
  assert.notInclude(memoInclude, "apps/web/src/content/**")
  assert.notInclude(memoInclude, "apps/web/src/pages/**")
}, 60_000)

test("Astro JSON archive opt-in requires validated preview stage and revision unless explicitly set locally", () => {
  const preview = { ...PROTOTYPE_ENV, STAGE: "pr-1638" }
  const valid = { ...preview, WEBSITE_REVISION: DEFAULT_REVISION }
  const cases: ReadonlyArray<
    readonly [boolean, Readonly<Record<string, string | undefined>>]
  > = [
    [true, valid],
    [false, preview],
    [false, { ...valid, WEBSITE_REVISION: ".." }],
    [false, { ...valid, WEBSITE_REVISION: "a/b" }],
    [false, { ...valid, STAGE: "pr-999" }],
    [false, { ...valid, PULL_REQUEST: "01638", STAGE: "pr-01638" }],
    [false, { ...valid, GITHUB_EVENT_NAME: "pull_request" }],
    [false, { ...valid, GITHUB_HEAD_REF: "other-branch" }],
    [true, { API_REFERENCE_JSON_ARCHIVES: "true" }],
    [false, { ...valid, API_REFERENCE_JSON_ARCHIVES: "false" }],
  ]
  for (const [expected, env] of cases) {
    assert.equal(
      resolveAstroJsonArchivesOptIn(env),
      expected,
      JSON.stringify(env),
    )
  }
})

test("write-alchemy-build-input preserves default shape and marks prototype preview / explicit local opt-in", async () => {
  const buildInputPath = join(
    import.meta.dirname,
    "../../.alchemy-build-input.json",
  )
  const scriptPath = join(
    import.meta.dirname,
    "../../scripts/write-alchemy-build-input.mjs",
  )
  const defaults = {
    API_REFERENCE_CURRENT_DATASET: "",
    API_REFERENCE_REMOTE: "",
    PUBLIC_POSTHOG_API_HOST: "",
    PUBLIC_POSTHOG_KEY: "",
  }
  const cases: ReadonlyArray<
    readonly [Record<string, string>, Record<string, string>]
  > = [
    [
      { API_REFERENCE_CURRENT_DATASET: "dataset-1" },
      { ...defaults, API_REFERENCE_CURRENT_DATASET: "dataset-1" },
    ],
    [
      PROTOTYPE_ENV,
      { ...defaults, API_REFERENCE_JSON_ARCHIVES_PREVIEW: "true" },
    ],
    [{ ...PROTOTYPE_ENV, API_REFERENCE_JSON_ARCHIVES: "false" }, defaults],
    [
      { API_REFERENCE_JSON_ARCHIVES: "true", WEBSITE_REVISION: "local-rev-1" },
      { ...defaults, API_REFERENCE_JSON_ARCHIVES: "true" },
    ],
  ]
  const previous = await readFile(buildInputPath, "utf8").catch(() => undefined)
  try {
    for (const [env, expected] of cases) {
      await execFileAsync(process.execPath, [scriptPath], {
        env: { PATH: process.env.PATH, ...env },
      })
      assert.deepEqual(
        JSON.parse(await readFile(buildInputPath, "utf8")),
        expected,
      )
    }
  } finally {
    if (previous === undefined) {
      await rm(buildInputPath, { force: true })
    } else {
      await writeFile(buildInputPath, previous)
    }
  }
})
