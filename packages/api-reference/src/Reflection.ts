import { Effect, FileSystem, PlatformError, Schema } from "effect"
import { TypeDocProjectReflection } from "@website/domain/ApiReference"
import type { ApiReferenceDatasetEntry } from "./ApiReferenceDataset.ts"
import { verify, type IntegrityError } from "./Artifacts.ts"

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
