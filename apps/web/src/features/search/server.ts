import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { SearchApi } from "./api"
import { Search, layer as layerSearch } from "./service"

const SearchHandlers = HttpApiBuilder.group(
  SearchApi,
  "search",
  Effect.fn(function* (handlers) {
    const search = yield* Search
    return handlers.handle("search", ({ query }) => search.search(query.query))
  }),
).pipe(Layer.provide(layerSearch))

export const SearchLayer = HttpApiBuilder.layer(SearchApi).pipe(
  Layer.provide(SearchHandlers),
)
