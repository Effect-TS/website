import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as PlatformError from "effect/PlatformError"
import * as Schema from "effect/Schema"
import { TypeDocProjectReflection } from "@website/domain/ApiReference"
import type { ApiReferenceDatasetEntry } from "./ApiReferenceDataset.ts"
import { verify, type IntegrityError } from "./Digest.ts"

const decodeReflection = Schema.decodeEffect(
  Schema.fromJsonString(TypeDocProjectReflection),
)
export const loadReflection: (
  entry: ApiReferenceDatasetEntry,
) => Effect.Effect<
  TypeDocProjectReflection,
  IntegrityError | PlatformError.PlatformError | Schema.SchemaError,
  FileSystem.FileSystem
> = Effect.fn("ApiReference.loadReflection")(function* ({
  reflectionPath,
  data,
  id,
}) {
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* fs.readFile(reflectionPath)
  yield* verify(id, bytes, data.reflectionDigest)
  return yield* decodeReflection(new TextDecoder().decode(bytes))
})
