import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Command from "alchemy/Command"
import * as GitHub from "@alchemy.run/github"
import * as Output from "alchemy/Output"
import * as Mixedbread from "@website/alchemy-mixedbread"
import { TURNSTILE_TEST_KEYS } from "./apps/web/src/features/motw-vote/turnstile-test-keys.ts"
import {
  isPreviewJsonArchiveDeployment,
  isValidWebsiteRevision,
  PREVIEW_JSON_ARCHIVE_PATH,
  PREVIEW_JSON_ARCHIVE_RELEASE,
  previewApiReferenceBucketName,
} from "./apps/web/src/features/api-reference/preview-json-archive.ts"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { apiReferenceBucketName } from "./stacks/config.ts"

const productionStoreId = Config.Redacted("MXBAI_VECTOR_STORE_ID")

// Each stage counts in its own rate-limit namespace, so a preview cannot use up
// the production limit. Namespaces are numbers.
const rateLimitNamespaceId = (stage: string): number => {
  let hash = 0
  for (const char of stage) hash = (hash * 31 + char.charCodeAt(0)) % 90_000
  return 1_000 + hash
}

const Website = (
  // The store a preview searches next to production. None outside previews
  // whose search content changed.
  overlayStoreId: Option.Option<Output.Output<string>>,
  searchApiKey: Config.Config<Redacted.Redacted>,
  previewArchive: Option.Option<Cloudflare.R2.Bucket>,
  // Shared with the purge command; only set on the isolated prototype preview.
  archivePurgeSecret: Option.Option<Output.Output<Redacted.Redacted>>,
) =>
  Cloudflare.Website.Astro(
    "WebsiteWorker",
    Effect.gen(function* () {
      const stage = yield* Alchemy.Stage

      // Module of the Week votes. Previews get their own empty database, which
      // goes away with the preview. Production keeps its votes if the stack is
      // ever destroyed.
      const motwVote = yield* Cloudflare.D1.Database("MotwVote", {
        migrations: "./apps/web/migrations",
      }).pipe(Alchemy.RemovalPolicy.retain(stage === "prod"))

      const apiReference =
        stage === "prod"
          ? yield* Cloudflare.R2.Bucket("ApiReference", {
              name: apiReferenceBucketName,
            }).pipe(Alchemy.RemovalPolicy.retain(true))
          : Option.getOrUndefined(previewArchive)

      // Signs the cookie that tells voters apart. It is made once per stage and
      // kept in the deploy state.
      const votesSecret = yield* Alchemy.Random("MotwVoteSecret")

      // The invisible human check votes need. Production gets a real widget.
      // Other stages use Cloudflare's test keys, whose check always passes,
      // because a widget only runs on the hostnames it lists.
      const turnstile =
        stage === "prod"
          ? yield* Cloudflare.Turnstile.Widget("MotwVoteTurnstile", {
              domains: ["effect.website"],
              mode: "invisible",
            })
          : undefined

      return {
        rootDir: "./apps/web",
        memo: {
          include: [
            ".alchemy-build-input.json",
            ".data/api-reference/**",
            "src/**",
            "public/**",
            "astro.config.ts",
            "package.json",
            "tsconfig.json",
          ],
          exclude: ["dist/**", ".astro/**", "node_modules/**"],
          lockfile: true,
          workspaces: "auto" as const,
        },
        astro: { output: "static" as const },
        assets: {
          htmlHandling: "drop-trailing-slash" as const,
          // Route the PostHog proxy through the Worker before the asset layer.
          runWorkerFirst: ["/_ingest/*"],
        },
        ...(stage === "prod"
          ? {
              domain: {
                name: "effect.website",
                redirects: ["www.effect.website"],
              },
              routes: [],
            }
          : {}),
        workersDev: true,
        dev: { port: 14337, strictPort: true },
        cache: {
          enabled: true,
          crossVersionCache: true,
        },
        env: {
          MXBAI_API_KEY: searchApiKey,
          MXBAI_VECTOR_STORE_ID: productionStoreId,
          ...Option.match(overlayStoreId, {
            onNone: () => ({}),
            onSome: (id) => ({ MXBAI_OVERLAY_STORE_ID: id }),
          }),
          KV_REST_API_URL: Config.Redacted("KV_REST_API_URL"),
          KV_REST_API_TOKEN: Config.Redacted("KV_REST_API_TOKEN"),
          ...(apiReference ? { API_REFERENCE: apiReference } : {}),
          ...(Option.isSome(previewArchive)
            ? { API_REFERENCE_JSON_ARCHIVES: "true" }
            : {}),
          ...Option.match(archivePurgeSecret, {
            onNone: () => ({}),
            onSome: (secret) => ({ API_ARCHIVE_PURGE_SECRET: secret }),
          }),
          DB: motwVote,
          MOTW_VOTE_SECRET: votesSecret.text,
          TURNSTILE_SITE_KEY: turnstile?.sitekey ?? TURNSTILE_TEST_KEYS.siteKey,
          TURNSTILE_SECRET:
            turnstile?.secret ?? Redacted.make(TURNSTILE_TEST_KEYS.secret),
          // 20 votes a minute for each client address
          MOTW_VOTE_LIMIT: Cloudflare.RateLimit("MOTW_VOTE_LIMIT", {
            namespaceId: rateLimitNamespaceId(stage),
            simple: { limit: 20, period: 60 },
          }),
        },
        sessionKVBindingName: false,
        prerenderEnvironment: "node" as const,
      }
    }),
  )

export default Alchemy.Stack(
  "EffectWebsite",
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      GitHub.providers(),
      Mixedbread.providers,
    ),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage
    const pullRequest = yield* Config.option(Config.Int("PULL_REQUEST"))
    const githubEventName = yield* Config.option(
      Config.String("GITHUB_EVENT_NAME"),
    )
    const githubHeadRef = yield* Config.option(Config.String("GITHUB_HEAD_REF"))
    const previewStoreEnabled = yield* Config.Boolean(
      "MXBAI_PREVIEW_STORE_ENABLED",
    ).pipe(Config.withDefault(false))
    const sha = yield* Config.String("WEBSITE_REVISION")
    let overlayStoreId = Option.none<Output.Output<string>>()
    let searchApiKey = Config.Redacted("MXBAI_API_KEY")
    // Set when the preview has its own search store, to the synchronization
    // the preview comment waits for.
    let searchSynchronized: Output.Output<unknown> | undefined
    let previewArchive = Option.none<Cloudflare.R2.Bucket>()
    // Set when the prototype preview seeds its isolated JSON archive bucket,
    // to the seed command output the preview comment waits for.
    let previewArchiveSeeded: Output.Output<string | undefined> | undefined
    let archivePurgeSecret = Option.none<Output.Output<Redacted.Redacted>>()

    if (previewStoreEnabled && Option.isSome(pullRequest)) {
      const store = yield* Mixedbread.VectorStore("PreviewSearchStore", {
        name: `effect-website-pr-${pullRequest.value}`,
        description: `Effect website search preview for PR ${pullRequest.value}`,
        expiresAfter: { anchor: "last_active_at", days: 7 },
        tags: ["effect-website-preview"],
        metadata: {
          lifecycle: "pull-request-preview",
          pullRequest: pullRequest.value,
          repository: "Effect-TS/website",
        },
        config: {
          contextualization: {
            with_file_context: true,
            with_metadata: ["file_path"],
          },
        },
      })
      const synchronization = yield* Command.Exec("SynchronizePreviewSearch", {
        command: `vp exec mixedbread sync --pr ${pullRequest.value} --sha ${sha}`,
        env: {
          MXBAI_VECTOR_STORE_ID: store.id,
          MXBAI_PRODUCTION_STORE_ID: productionStoreId,
        },
        memo: {
          include: [
            "apps/web/src/content/docs/**",
            "apps/web/src/content/blog/**",
            "apps/web/src/content.config.ts",
            "apps/web/.data/api-reference/**",
            "apps/web/src/features/api-reference/**",
            "apps/web/src/features/search/domain.ts",
            "packages/api-reference/**",
            "packages/domain/**",
            "packages/mixedbread/**",
            "pnpm-lock.yaml",
          ],
        },
        timeout: "30 minutes",
      })
      // The Worker only needs the store's ID, so the website builds while the
      // store synchronizes.
      overlayStoreId = Option.some(store.id)
      searchSynchronized = synchronization.hash.input
      // The production search key is scoped to the production store. Mixedbread
      // only issues API keys from its web app, so previews share a key created
      // there. It needs search on the production store and on the tag
      // `effect-website-preview`, plus read on that tag for the preview store's
      // metadata, which lists the production files the preview hides.
      searchApiKey = Config.Redacted("MXBAI_PREVIEW_SEARCH_API_KEY")
    }

    const previewJsonArchiveEnabled =
      Option.isSome(pullRequest) &&
      isPreviewJsonArchiveDeployment({
        eventName: Option.getOrUndefined(githubEventName),
        headRef: Option.getOrUndefined(githubHeadRef),
        pullRequest: pullRequest.value,
        stage,
      }) &&
      isValidWebsiteRevision(sha)

    if (previewJsonArchiveEnabled && Option.isSome(pullRequest)) {
      const bucket = yield* Cloudflare.R2.Bucket("ApiReference", {
        name: previewApiReferenceBucketName(pullRequest.value),
        forceDestroy: true,
      })
      const seed = yield* Command.Exec("SeedPreviewArchive", {
        command: "node apps/web/scripts/seed-preview-archive.ts",
        env: {
          PREVIEW_ARCHIVE_BUCKET: bucket.bucketName,
        },
        memo: {
          include: [
            "apps/web/ec.config.mjs",
            "apps/web/scripts/export-api-archive-lib.ts",
            "apps/web/scripts/export-api-archive.ts",
            "apps/web/scripts/seed-preview-archive.ts",
            "apps/web/src/features/api-reference/archive-data.ts",
            "packages/api-reference/**",
            "packages/domain/**",
            "pnpm-lock.yaml",
          ],
        },
        timeout: "30 minutes",
      })
      previewArchive = Option.some(bucket)
      previewArchiveSeeded = seed.hash.input
      archivePurgeSecret = Option.some(
        (yield* Alchemy.Random("ArchivePurgeSecret")).text,
      )
    }

    const website = yield* Website(
      overlayStoreId,
      searchApiKey,
      previewArchive,
      archivePurgeSecret,
    )

    // Cached archived API pages outlive Worker deploys, so the prototype preview
    // purges them once the new Worker is live. It only re-runs when the archive
    // rendering inputs or the seeded data change, not on unrelated deploys.
    let previewArchivePurged: Output.Output<unknown> | undefined
    if (
      previewArchiveSeeded !== undefined &&
      Option.isSome(archivePurgeSecret)
    ) {
      const purge = yield* Command.Exec("PurgePreviewArchive", {
        command: "node apps/web/scripts/purge-preview-archive.ts",
        env: {
          PREVIEW_WORKER_URL: website.url,
          API_ARCHIVE_PURGE_SECRET: archivePurgeSecret.value,
          // Not read by the script: a new seed changes the props, which re-runs
          // the purge.
          PREVIEW_ARCHIVE_SEED: previewArchiveSeeded,
        },
        memo: {
          include: [
            "apps/web/astro.config.ts",
            "apps/web/ec.config.mjs",
            "apps/web/package.json",
            "apps/web/tsconfig.json",
            "apps/web/scripts/purge-preview-archive.ts",
            "apps/web/src/assets/**",
            "apps/web/src/components/**",
            "apps/web/src/features/api-reference/**",
            "apps/web/src/features/open-graph/**",
            "apps/web/src/layouts/**",
            "apps/web/src/lib/**",
            "apps/web/src/plugins/**",
            "apps/web/src/styles/**",
            "packages/api-reference/**",
            "packages/domain/**",
            "pnpm-lock.yaml",
          ],
        },
        timeout: "5 minutes",
      })
      previewArchivePurged = purge.hash.input
    }

    yield* Option.match(pullRequest, {
      onNone: () => Effect.void,
      onSome: (issueNumber) =>
        Effect.gen(function* () {
          // Only announce the preview once its search and preview archive reflect
          // the pull request and stale archived pages are purged.
          const waitFor = [
            ...(searchSynchronized === undefined ? [] : [searchSynchronized]),
            ...(previewArchiveSeeded === undefined
              ? []
              : [previewArchiveSeeded]),
            ...(previewArchivePurged === undefined
              ? []
              : [previewArchivePurged]),
          ]
          const url =
            waitFor.length === 0
              ? website.url
              : Output.all(website.url, Output.all(...waitFor)).pipe(
                  Output.map(([previewUrl]) => previewUrl),
                )
          const body = url.pipe(
            Output.map((previewUrl) => {
              const lines = [
                "## Cloudflare Preview",
                "",
                `**URL:** ${previewUrl}`,
              ]
              if (previewArchiveSeeded !== undefined && previewUrl) {
                lines.push(
                  "",
                  `**API JSON Archive (${PREVIEW_JSON_ARCHIVE_RELEASE}):** ${previewUrl.replace(/\/$/, "")}${PREVIEW_JSON_ARCHIVE_PATH}`,
                )
              }
              lines.push(
                "",
                `Built from commit [${sha.slice(0, 7)}](https://github.com/Effect-TS/website/commit/${sha}).`,
                "",
                "---",
                "_This comment updates automatically with each deployment._",
              )
              return lines.join("\n")
            }),
          )
          yield* GitHub.Comment("preview-comment", {
            owner: "Effect-TS",
            repository: "website",
            issueNumber,
            body,
          })
        }),
    })

    return {
      workerName: website.workerName,
      websiteUrl: website.url,
    }
  }),
)
