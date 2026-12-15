import * as Context from "effect/Context"
import * as Layer from "effect/Layer"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import { ShortenApi } from "./api"

// The generated client has no requirements. Both branches of its generic response-mode condition resolve to never.
// oxlint-disable-next-line effecttsgo/leaking-requirements
export class ShortenClient extends Context.Service<
  ShortenClient,
  HttpApiClient.ForApi<typeof ShortenApi>
>()("app/ShortenClient") {}

export const layer = Layer.effect(
  ShortenClient,
  HttpApiClient.make(ShortenApi),
).pipe(Layer.provide(FetchHttpClient.layer))
