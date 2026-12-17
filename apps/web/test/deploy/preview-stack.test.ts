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

interface StackGraphOptions {
  readonly stage: "prod" | "pr-1638" | "pr-999"
  readonly env?: Readonly<Record<string, string | undefined>>
}

const stackGraph = async (
  stageOrOptions: "prod" | "pr-1638" | StackGraphOptions,
) => {
  const { stage, env = {} } =
    typeof stageOrOptions === "string"
      ? { stage: stageOrOptions }
      : stageOrOptions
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
  const stateLayer = State.inMemoryState()
  return Effect.runPromise(
    evalStack(
      EffectWebsite,
      (stack) =>
        Effect.gen(function* () {
          const byId = new Map(
            Object.values(stack.resources).map((resource) => [
              resource.LogicalId,
              resource,
            ]),
          )
          const commentResource = byId.get("preview-comment")
          const commentBody =
            commentResource === undefined
              ? undefined
              : yield* Output.evaluate(commentResource.Props.body, {
                  ...(byId.has("WebsiteWorker")
                    ? {
                        [byId.get("WebsiteWorker")!.FQN]: {
                          url: "https://preview.example.workers.dev",
                        },
                      }
                    : {}),
                  ...(byId.has("SynchronizePreviewSearch")
                    ? {
                        [byId.get("SynchronizePreviewSearch")!.FQN]: {
                          hash: { input: "search-hash" },
                        },
                      }
                    : {}),
                  ...(byId.has("SeedPreviewArchive")
                    ? {
                        [byId.get("SeedPreviewArchive")!.FQN]: {
                          hash: { input: "seed-hash" },
                        },
                      }
                    : {}),
                  ...(byId.has("PurgePreviewArchive")
                    ? {
                        [byId.get("PurgePreviewArchive")!.FQN]: {
                          hash: { input: "purge-hash" },
                        },
                      }
                    : {}),
                })
          const seedResource = byId.get("SeedPreviewArchive")
          const seedBucketEnv =
            seedResource === undefined || !byId.has("ApiReference")
              ? undefined
              : yield* Output.evaluate(
                  seedResource.Props.env?.PREVIEW_ARCHIVE_BUCKET,
                  {
                    [byId.get("ApiReference")!.FQN]: {
                      bucketName: "effect-website-api-pr-1638",
                    },
                  },
                )
          const purgeResource = byId.get("PurgePreviewArchive")
          const secretResource = byId.get("ArchivePurgeSecret")
          const upstream = {
            ...(byId.has("WebsiteWorker")
              ? {
                  [byId.get("WebsiteWorker")!.FQN]: {
                    url: "https://preview.example.workers.dev",
                  },
                }
              : {}),
            ...(byId.has("SeedPreviewArchive")
              ? {
                  [byId.get("SeedPreviewArchive")!.FQN]: {
                    hash: { input: "seed-hash" },
                  },
                }
              : {}),
            ...(secretResource === undefined
              ? {}
              : {
                  [secretResource.FQN]: {
                    text: Redacted.make("purge-secret"),
                  },
                }),
          }
          const purgeEnv =
            purgeResource === undefined
              ? undefined
              : yield* Output.evaluate(purgeResource.Props.env, upstream)
          const websitePurgeSecret =
            secretResource === undefined
              ? undefined
              : yield* Output.evaluate(
                  byId.get("WebsiteWorker")?.Props.env
                    ?.API_ARCHIVE_PURGE_SECRET,
                  upstream,
                )
          return {
            purge: purgeResource?.Props,
            purgeEnv,
            websitePurgeSecret,
            bucket: byId.get("ApiReference")?.Props,
            bucketRemovalPolicy: byId.get("ApiReference")?.RemovalPolicy,
            website: byId.get("WebsiteWorker")?.Props,
            seed: seedResource?.Props,
            seedBucketEnv,
            commentBody,
            graph: new Map(
              Object.values(stack.resources).map((resource) => [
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
          stateLayer,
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

test("a preview builds the website while its search index syncs, and comments only after both", async () => {
  const { graph, website, commentBody } = await stackGraph("pr-1638")

  assert.isFalse(graph.has("ApiReference"))
  assert.isFalse(graph.has("SeedPreviewArchive"))
  assert.isFalse(graph.has("PurgePreviewArchive"))
  assert.isFalse(graph.has("ArchivePurgeSecret"))
  assert.isUndefined(website?.env?.API_ARCHIVE_PURGE_SECRET)
  assert.isUndefined(website?.env?.API_REFERENCE)
  assert.isUndefined(website?.env?.API_REFERENCE_JSON_ARCHIVES)
  assert.isUndefined(website?.env?.WEBSITE_REVISION)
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
  } = await stackGraph({
    stage: "pr-1638",
    env: {
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
    },
  })

  assert.include(bucket, {
    name: "effect-website-api-pr-1638",
    forceDestroy: true,
  })
  assert.notEqual(bucketRemovalPolicy, "retain")

  assert.isTrue(dependsOn(graph, "WebsiteWorker", "ApiReference"))
  assert.equal(website?.env?.API_REFERENCE_JSON_ARCHIVES, "true")
  assert.isUndefined(website?.env?.WEBSITE_REVISION)

  assert.equal(seed?.command, "node apps/web/scripts/seed-preview-archive.ts")
  assert.equal(seedBucketEnv, "effect-website-api-pr-1638")
  assert.isTrue(dependsOn(graph, "SeedPreviewArchive", "ApiReference"))
  assert.isFalse(dependsOn(graph, "WebsiteWorker", "SeedPreviewArchive"))
  assert.isFalse(dependsOn(graph, "SeedPreviewArchive", "WebsiteWorker"))

  const memoInclude = seed?.memo?.include ?? []
  assert.include(memoInclude, "apps/web/scripts/seed-preview-archive.ts")
  assert.include(memoInclude, "apps/web/scripts/export-api-archive-lib.ts")
  assert.include(
    memoInclude,
    "apps/web/src/features/api-reference/archive-data.ts",
  )
  assert.notInclude(memoInclude, "apps/web/src/**")
  assert.notInclude(memoInclude, "apps/web/src/features/api-reference/**")

  assert.isTrue(dependsOn(graph, "preview-comment", "WebsiteWorker"))
  assert.isTrue(dependsOn(graph, "preview-comment", "SynchronizePreviewSearch"))
  assert.isTrue(dependsOn(graph, "preview-comment", "SeedPreviewArchive"))
  assert.include(
    commentBody,
    `https://preview.example.workers.dev${PREVIEW_JSON_ARCHIVE_PATH}`,
  )
}, 60_000)

test("prototype PR preview comment waits for seed even when search overlay is disabled", async () => {
  const { commentBody, graph } = await stackGraph({
    stage: "pr-1638",
    env: {
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
      MXBAI_PREVIEW_STORE_ENABLED: "false",
    },
  })

  assert.isFalse(graph.has("SynchronizePreviewSearch"))
  assert.isTrue(dependsOn(graph, "preview-comment", "WebsiteWorker"))
  assert.isTrue(dependsOn(graph, "preview-comment", "SeedPreviewArchive"))
  assert.include(
    commentBody,
    `https://preview.example.workers.dev${PREVIEW_JSON_ARCHIVE_PATH}`,
  )
}, 60_000)

test("prototype PR preview opt-in stays off for mismatched stages and non-pull_request_target events", async () => {
  const mismatchedStage = await stackGraph({
    stage: "pr-999",
    env: {
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
    },
  })
  assert.isFalse(mismatchedStage.graph.has("ApiReference"))
  assert.isFalse(mismatchedStage.graph.has("SeedPreviewArchive"))
  assert.isFalse(mismatchedStage.graph.has("PurgePreviewArchive"))

  const pullRequestCheck = await stackGraph({
    stage: "pr-1638",
    env: {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
    },
  })
  assert.isFalse(pullRequestCheck.graph.has("ApiReference"))
  assert.isFalse(pullRequestCheck.graph.has("SeedPreviewArchive"))
  assert.isFalse(pullRequestCheck.graph.has("PurgePreviewArchive"))
}, 60_000)

test("production binds the stable API reference bucket to the website and never enables prototype preview wiring", async () => {
  const { bucket, bucketRemovalPolicy, website, graph } = await stackGraph({
    stage: "prod",
    env: {
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
    },
  })
  assert.include(bucket, { name: "effect-website-api-reference" })
  assert.isUndefined(bucket?.forceDestroy)
  assert.equal(bucketRemovalPolicy, "retain")
  assert.isTrue(dependsOn(graph, "WebsiteWorker", "ApiReference"))
  assert.isFalse(graph.has("SeedPreviewArchive"))
  assert.isFalse(graph.has("PurgePreviewArchive"))
  assert.isFalse(graph.has("ArchivePurgeSecret"))
  assert.isUndefined(website?.env?.API_ARCHIVE_PURGE_SECRET)
  assert.isUndefined(website?.env?.API_REFERENCE_JSON_ARCHIVES)
  assert.isUndefined(website?.env?.WEBSITE_REVISION)
}, 60_000)

test("prototype PR preview purges archived pages after the website and seed, with a secret shared only with the Worker", async () => {
  const { purge, purgeEnv, websitePurgeSecret, graph } = await stackGraph({
    stage: "pr-1638",
    env: {
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
    },
  })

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

  assert.equal(
    purgeEnv?.PREVIEW_WORKER_URL,
    "https://preview.example.workers.dev",
  )
  assert.equal(purgeEnv?.PREVIEW_ARCHIVE_SEED, "seed-hash")
  assert.isTrue(Redacted.isRedacted(purgeEnv?.API_ARCHIVE_PURGE_SECRET))
  assert.isTrue(Redacted.isRedacted(websitePurgeSecret))
  assert.equal(
    Redacted.value(purgeEnv!.API_ARCHIVE_PURGE_SECRET as Redacted.Redacted),
    "purge-secret",
  )
  assert.equal(
    Redacted.value(websitePurgeSecret as Redacted.Redacted),
    "purge-secret",
  )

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
  assert.isTrue(
    resolveAstroJsonArchivesOptIn({
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
      STAGE: "pr-1638",
      WEBSITE_REVISION: DEFAULT_REVISION,
    }),
  )
  assert.isFalse(
    resolveAstroJsonArchivesOptIn({
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
      STAGE: "pr-1638",
    }),
  )
  assert.isFalse(
    resolveAstroJsonArchivesOptIn({
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
      STAGE: "pr-999",
      WEBSITE_REVISION: DEFAULT_REVISION,
    }),
  )
  assert.isFalse(
    resolveAstroJsonArchivesOptIn({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
      STAGE: "pr-1638",
      WEBSITE_REVISION: DEFAULT_REVISION,
    }),
  )
  assert.isFalse(
    resolveAstroJsonArchivesOptIn({
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: "other-branch",
      PULL_REQUEST: "1638",
      STAGE: "pr-1638",
      WEBSITE_REVISION: DEFAULT_REVISION,
    }),
  )
  assert.isTrue(
    resolveAstroJsonArchivesOptIn({
      API_REFERENCE_JSON_ARCHIVES: "true",
    }),
  )
  assert.isFalse(
    resolveAstroJsonArchivesOptIn({
      API_REFERENCE_JSON_ARCHIVES: "false",
      GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
      GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      PULL_REQUEST: "1638",
      STAGE: "pr-1638",
      WEBSITE_REVISION: DEFAULT_REVISION,
    }),
  )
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
  const previous = await readFile(buildInputPath, "utf8").catch(() => undefined)
  try {
    await execFileAsync(process.execPath, [scriptPath], {
      env: {
        PATH: process.env.PATH,
        API_REFERENCE_CURRENT_DATASET: "dataset-1",
      },
    })
    assert.deepEqual(JSON.parse(await readFile(buildInputPath, "utf8")), {
      API_REFERENCE_CURRENT_DATASET: "dataset-1",
      API_REFERENCE_REMOTE: "",
      PUBLIC_POSTHOG_API_HOST: "",
      PUBLIC_POSTHOG_KEY: "",
    })

    await execFileAsync(process.execPath, [scriptPath], {
      env: {
        PATH: process.env.PATH,
        GITHUB_EVENT_NAME: PREVIEW_JSON_ARCHIVE_EVENT,
        GITHUB_HEAD_REF: PREVIEW_JSON_ARCHIVE_BRANCH,
      },
    })
    assert.deepEqual(JSON.parse(await readFile(buildInputPath, "utf8")), {
      API_REFERENCE_CURRENT_DATASET: "",
      API_REFERENCE_REMOTE: "",
      PUBLIC_POSTHOG_API_HOST: "",
      PUBLIC_POSTHOG_KEY: "",
      API_REFERENCE_JSON_ARCHIVES_PREVIEW: "true",
    })

    await execFileAsync(process.execPath, [scriptPath], {
      env: {
        PATH: process.env.PATH,
        API_REFERENCE_JSON_ARCHIVES: "true",
        WEBSITE_REVISION: "local-rev-1",
      },
    })
    assert.deepEqual(JSON.parse(await readFile(buildInputPath, "utf8")), {
      API_REFERENCE_CURRENT_DATASET: "",
      API_REFERENCE_REMOTE: "",
      PUBLIC_POSTHOG_API_HOST: "",
      PUBLIC_POSTHOG_KEY: "",
      API_REFERENCE_JSON_ARCHIVES: "true",
    })
  } finally {
    if (previous === undefined) {
      await rm(buildInputPath, { force: true })
    } else {
      await writeFile(buildInputPath, previous)
    }
  }
})
