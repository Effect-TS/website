import * as Schema from "effect/Schema"

export class ShortenError extends Schema.TaggedError<
  ShortenError,
  { readonly brand: unique symbol }
>()("ShortenError", {
  reason: Schema.Literals(["TooLarge", "Unknown"]),
  method: Schema.String,
}) {}
