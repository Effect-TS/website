import { Effect, Schema } from "effect"
import { Digest, manifestJson, readVerified } from "./Artifacts.ts"

const decodeManifest = Schema.decodeEffect(manifestJson)
export const loadDataset = Effect.fn("ApiReference.loadDataset")(function* (
  id: string,
) {
  const hash = yield* Schema.decodeEffect(Digest)(id)
  return yield* decodeManifest(
    yield* readVerified(`datasets/${hash}.json`, hash),
  )
})
