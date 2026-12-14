import * as Crypto from "node:crypto"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export const Digest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ContentHash"))
export type Digest = typeof Digest.Type
export const ModuleDigest = Digest.pipe(Schema.brand("ModuleDigest"))
export type ModuleDigest = typeof ModuleDigest.Type
export const DatasetId = Digest.pipe(Schema.brand("DatasetId"))
export type DatasetId = typeof DatasetId.Type
export function digest(bytes: string | Uint8Array) {
  return Digest.make(Crypto.createHash("sha256").update(bytes).digest("hex"))
}

export class IntegrityError extends Schema.TaggedError<
  IntegrityError,
  { readonly brand: unique symbol }
>()("IntegrityError", {
  key: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export const verify = Effect.fnUntraced(function* (
  key: string,
  bytes: string | Uint8Array,
  expected: string,
) {
  const actual = digest(bytes)
  if (actual !== expected) {
    return yield* new IntegrityError({ key, expected, actual })
  }
})
