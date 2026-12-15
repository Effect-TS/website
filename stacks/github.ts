import * as Alchemy from "alchemy"
import * as OnePassword from "@alchemy.run/1password"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as GitHub from "@alchemy.run/github"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { apiReferenceBucketName } from "./config.ts"

const productionSecrets = {
  R2_ACCESS_KEY_ID:
    "op://Effect Website/Cloudflare - API Reference/access_key_id",
  R2_SECRET_ACCESS_KEY:
    "op://Effect Website/Cloudflare - API Reference/secret_access_key",
}

const applicationSecrets = {
  ...productionSecrets,
  MXBAI_ADMIN_API_KEY:
    "op://Effect Website/Mixedbread - Production/sync_api_key",
  MXBAI_PREVIEW_ADMIN_API_KEY:
    "op://Effect Website/Mixedbread - Preview/sync_api_key",
  MXBAI_SEARCH_API_KEY:
    "op://Effect Website/Mixedbread - Production/search_api_key",
  MXBAI_PREVIEW_SEARCH_API_KEY:
    "op://Effect Website/Mixedbread - Preview/search_api_key",
  MXBAI_VECTOR_STORE_ID:
    "op://Effect Website/Mixedbread - Production/vector_store_id",
  KV_REST_API_URL: "op://Effect Website/Upstash - Website/rest_api_url",
  KV_REST_API_TOKEN: "op://Effect Website/Upstash - Website/rest_api_token",
}

export default Alchemy.Stack(
  "EffectWebsiteGitHub",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), GitHub.providers()),
    state: Cloudflare.state(),
    secrets: [
      // Keep shell credentials available, but prefer vault values for mapped keys.
      Alchemy.Secrets.ProcessEnv(),
      OnePassword.SecretReferences({
        references: {
          ...applicationSecrets,
          CLOUDFLARE_ACCOUNT_ID:
            "op://Effect Website/Cloudflare - Website/account_id",
          CLOUDFLARE_ZONE_ID:
            "op://Effect Website/Cloudflare - Website/zone_id",
          PUBLIC_POSTHOG_KEY:
            "op://Effect Website/PostHog - Website/project_token",
          PUBLIC_POSTHOG_API_HOST:
            "op://Effect Website/PostHog - Website/api_host",
        },
      }),
    ],
  },
  Effect.gen(function* () {
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment
    // Refuse to provision the CI token against a different Cloudflare account.
    yield* Config.Literal(accountId, "CLOUDFLARE_ACCOUNT_ID")
    const zoneId = yield* Config.NonEmptyString("CLOUDFLARE_ZONE_ID")

    const apiToken = yield* Cloudflare.ApiToken.AccountApiToken("ci-token", {
      name: "effect-website-ci",
      accountId,
      policies: [
        {
          effect: "allow",
          permissionGroups: [
            "D1 Write",
            "Secrets Store Write",
            "Turnstile Sites Write",
            "Workers R2 Storage Write",
            "Workers Scripts Write",
          ],
          resources: {
            [`com.cloudflare.api.account.${accountId}`]: "*",
          },
        },
        {
          effect: "allow",
          permissionGroups: [
            "Dynamic URL Redirects Write",
            "Workers Routes Write",
            "Zone Read",
          ],
          resources: {
            [`com.cloudflare.api.account.${accountId}`]: {
              [`com.cloudflare.api.account.zone.${zoneId}`]: "*",
            },
          },
        },
      ],
    })

    const repository = {
      owner: "Effect-TS",
      repository: "website",
    }
    yield* Effect.all([
      GitHub.Secret("cloudflare-api-token", {
        ...repository,
        name: "CLOUDFLARE_API_TOKEN",
        value: apiToken.value,
      }),
      GitHub.Secret("cloudflare-account-id", {
        ...repository,
        name: "CLOUDFLARE_ACCOUNT_ID",
        value: Redacted.make(accountId),
      }),
      ...Object.keys(applicationSecrets).map((name) =>
        Config.schema(Schema.Redacted(Schema.NonEmptyString), name).pipe(
          Effect.flatMap((value) =>
            GitHub.Secret(name.toLowerCase().replaceAll("_", "-"), {
              ...repository,
              ...(Object.hasOwn(productionSecrets, name)
                ? { environment: "Production" }
                : {}),
              name,
              value,
            }),
          ),
        ),
      ),
    ])

    yield* GitHub.Variable("api-reference-bucket", {
      ...repository,
      name: "API_REFERENCE_BUCKET",
      value: apiReferenceBucketName,
    })
    yield* GitHub.Variable("public-posthog-api-host", {
      ...repository,
      name: "PUBLIC_POSTHOG_API_HOST",
      value: yield* Config.NonEmptyString("PUBLIC_POSTHOG_API_HOST"),
    })
    yield* GitHub.Variable("public-posthog-key", {
      ...repository,
      name: "PUBLIC_POSTHOG_KEY",
      value: yield* Config.NonEmptyString("PUBLIC_POSTHOG_KEY"),
    })

    return {
      apiTokenName: apiToken.name,
      repository: `${repository.owner}/${repository.repository}`,
    }
  }),
)
