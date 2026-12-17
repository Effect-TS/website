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
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import EffectWebsite from "../../../../alchemy.run.ts"

const execFileAsync = promisify(execFile)

const PREVIEW_URL = "https://preview.example.workers.dev"
const JSON_ARCHIVES_ON = { API_REFERENCE_JSON_ARCHIVES: "true" }

// What each upstream resource resolves to when the test evaluates the props
// that depend on it, by logical ID.
const UPSTREAM: Readonly<Record<string, unknown>> = {
  WebsiteWorker: { url: PREVIEW_URL },
  SynchronizePreviewSearch: { hash: { input: "search-hash" } },
}

const stackGraph = async (
  stage: "prod" | "pr-1638",
  env: Readonly<Record<string, string | undefined>> = {},
) => {
  for (const [name, value] of Object.entries({
    PULL_REQUEST: stage === "prod" ? undefined : "1638",
    MXBAI_PREVIEW_STORE_ENABLED: String(stage !== "prod"),
    WEBSITE_REVISION: "0123456789abcdef0123456789abcdef01234567",
    MXBAI_API_KEY: "search-key",
    MXBAI_PREVIEW_SEARCH_API_KEY: "preview-search-key",
    MXBAI_VECTOR_STORE_ID: "production-store",
    KV_REST_API_URL: "https://kv.example.com",
    KV_REST_API_TOKEN: "kv-token",
    API_REFERENCE_JSON_ARCHIVES: undefined,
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
          return {
            bucket: byId.get("ApiReference")?.Props,
            bucketRemovalPolicy: byId.get("ApiReference")?.RemovalPolicy,
            website,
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

// No prototype seed, purge command, generated secret or purge secret remains
// in any stage. Production starts each Worker version with a cold edge cache,
// whether or not JSON archives are on. Previews keep sharing it.
const assertNoPrototypeArchive = (
  stage: "prod" | "pr-1638",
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
  assert.equal(website?.cache?.crossVersionCache, stage !== "prod")
  assert.isUndefined(website?.env?.API_REFERENCE_JSON_ARCHIVES)
  assert.isUndefined(website?.env?.API_ARCHIVE_PURGE_SECRET)
  assert.isUndefined(website?.env?.WEBSITE_REVISION)
}

test("a preview builds the website while its search index syncs, and comments only after both", async () => {
  const { graph, website, commentBody } = await stackGraph("pr-1638")

  assertNoPrototypeArchive("pr-1638", graph, website)
  assert.isFalse(graph.has("ApiReference"))
  assert.isUndefined(website?.env?.API_REFERENCE)
  assert.isTrue(dependsOn(graph, "WebsiteWorker", "PreviewSearchStore"))
  assert.isFalse(dependsOn(graph, "WebsiteWorker", "SynchronizePreviewSearch"))
  assert.isTrue(dependsOn(graph, "preview-comment", "WebsiteWorker"))
  assert.isTrue(dependsOn(graph, "preview-comment", "SynchronizePreviewSearch"))
  assert.include(commentBody, `**URL:** ${PREVIEW_URL}`)
  assert.notInclude(commentBody, "/releases/")
}, 60_000)

test("a preview never gets the bucket, even with JSON archives on", async () => {
  const { graph, website } = await stackGraph("pr-1638", JSON_ARCHIVES_ON)
  assertNoPrototypeArchive("pr-1638", graph, website)
  assert.isFalse(graph.has("ApiReference"))
  assert.isUndefined(website?.env?.API_REFERENCE)
}, 60_000)

test("production keeps the retained bucket and a per-version cache whether JSON archives are on or off", async () => {
  for (const env of [
    {},
    JSON_ARCHIVES_ON,
    { API_REFERENCE_JSON_ARCHIVES: "" },
  ]) {
    const { bucket, bucketRemovalPolicy, website, graph } = await stackGraph(
      "prod",
      env,
    )
    assert.include(bucket, { name: "effect-website-api-reference" })
    assert.isUndefined(bucket?.forceDestroy)
    assert.equal(bucketRemovalPolicy, "retain")
    assert.isTrue(dependsOn(graph, "WebsiteWorker", "ApiReference"))
    assertNoPrototypeArchive("prod", graph, website)
    assert.isFalse(graph.has("preview-comment"))
  }
}, 60_000)

test("write-alchemy-build-input keeps the default shape and keys the memo only on opt-in", async () => {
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
    [{}, defaults],
    [
      { API_REFERENCE_CURRENT_DATASET: "dataset-1" },
      { ...defaults, API_REFERENCE_CURRENT_DATASET: "dataset-1" },
    ],
    [{ API_REFERENCE_JSON_ARCHIVES: "false" }, defaults],
    [{ API_REFERENCE_JSON_ARCHIVES: "1" }, defaults],
    [
      { API_REFERENCE_JSON_ARCHIVES: "true" },
      { ...defaults, API_REFERENCE_JSON_ARCHIVES: "true" },
    ],
    [
      {
        API_REFERENCE_REMOTE: "true",
        API_REFERENCE_CURRENT_DATASET: "dataset-1",
        API_REFERENCE_JSON_ARCHIVES: "true",
      },
      {
        ...defaults,
        API_REFERENCE_REMOTE: "true",
        API_REFERENCE_JSON_ARCHIVES: "true",
      },
    ],
    // The prototype branch no longer opts in on its own.
    [
      {
        GITHUB_EVENT_NAME: "pull_request_target",
        GITHUB_HEAD_REF: "t3/api-json-archive-prototype",
        PULL_REQUEST: "1638",
      },
      defaults,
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
        JSON.stringify(env),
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
