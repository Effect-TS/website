import { apiRoutes } from "../src/features/api-reference/routes"
import { fileURLToPath } from "node:url"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Publish from "@website/api-reference/Publish"
import type { AstroUserConfig } from "astro"
import { Release } from "@website/domain/ApiReference"
import web from "../astro.config"
import { apiReferenceLinkVerification } from "../src/features/api-reference/link-verification"
import { apiReferencePlugin } from "../src/features/api-reference/plugin"

// Independent static renderer. No docs collections, redirects or Worker routes.
const release = Effect.runSync(
  Config.option(Config.schema(Release, "API_REFERENCE_RELEASE")).pipe(
    Effect.map(Option.getOrUndefined),
  ),
)
const api = apiReferencePlugin(release)

export default {
  ...web,
  srcDir: "./src",
  outDir: "../dist-api",
  publicDir: "./public",
  cacheDir: "../.astro-cache/api-renderer",
  redirects: {},
  build: { ...web.build, assets: "api-assets" },
  vite: {
    ...web.vite,
    plugins: [
      ...(web.vite?.plugins ?? []).filter(
        (plugin) =>
          !(plugin && "name" in plugin && plugin.name === "api-reference"),
      ),
      api.plugin,
    ],
  },
  integrations: [
    ...(web.integrations ?? [])
      .flat()
      .filter(
        (plugin) =>
          plugin &&
          plugin.name !== "posthog-ingest-proxy" &&
          plugin.name !== "api-delivery" &&
          plugin.name !== "api-pages" &&
          plugin.name !== "api-reference-link-verification",
      ),
    apiRoutes(release),
    apiReferenceLinkVerification(),
    {
      name: "api-renderer",
      hooks: {
        "astro:build:done": ({ dir }) =>
          Effect.gen(function* () {
            const publisher = yield* Publish.Publisher
            const channels = yield* api.channels
            yield* publisher.prepareRender(
              fileURLToPath(dir),
              channels,
              release,
            )
          }).pipe(
            Effect.provide(
              Publish.layer.pipe(Layer.provideMerge(NodeServices.layer)),
            ),
            Effect.runPromise,
          ),
      },
    },
  ],
} satisfies AstroUserConfig
