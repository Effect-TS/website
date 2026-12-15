import * as Aws4Fetch from "aws4fetch"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"

export class ObjectStore extends Context.Service<
  ObjectStore,
  {
    /**
     * Reads the bytes at `key` and preserves the ETag exactly as the store returned it,
     * including quotes, for a later `putObjectIfMatch`. The ETag may be absent.
     * A 404 returns `None`. Other read failures yield `StorageError`.
     */
    readonly getObject: (
      key: string,
    ) => Effect.Effect<Option.Option<StoredObject>, StorageError>

    /**
     * Creates the object only if the key is unused. Returns `true` on creation
     * and `false` if the store rejects the write because the key already exists.
     * The caller must read the existing object to verify its contents.
     * Other write failures yield `StorageError`.
     */
    readonly putObjectIfAbsent: (
      key: string,
      bytes: Uint8Array,
    ) => Effect.Effect<boolean, StorageError>

    /**
     * Replaces the object only if its current ETag matches the value from
     * `getObject`. Returns `true` on replacement and `false` when the store rejects
     * the precondition (HTTP 412). Read the object again before retrying
     * a conflicting update. Other write failures yield `StorageError`.
     */
    readonly putObjectIfMatch: (
      key: string,
      bytes: Uint8Array,
      etag: string,
    ) => Effect.Effect<boolean, StorageError>
  }
>()("@website/api-reference/ObjectStore") {}

export interface StoredObject {
  readonly bytes: Uint8Array
  readonly etag: string | undefined
}

export class StorageError extends Schema.TaggedError<
  StorageError,
  { readonly brand: unique symbol }
>()("StorageError", {
  key: Schema.String,
  operation: Schema.String,
  status: Schema.optional(Schema.Finite),
  cause: Schema.optional(Schema.Defect()),
}) {}

type WriteCondition = { "If-None-Match": "*" } | { "If-Match": string }

class SigningError extends Data.TaggedError("SigningError")<{
  readonly cause: unknown
}> {}

const makeR2 = Effect.gen(function* () {
  const account = yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID")
  const bucket = yield* Config.NonEmptyString("API_REFERENCE_BUCKET")
  const url = (key: string) =>
    `https://${account}.r2.cloudflarestorage.com/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`

  const signer = new Aws4Fetch.AwsClient({
    accessKeyId: Redacted.value(yield* Config.Redacted("R2_ACCESS_KEY_ID")),
    secretAccessKey: Redacted.value(
      yield* Config.Redacted("R2_SECRET_ACCESS_KEY"),
    ),
    region: "auto",
    service: "s3",
  })

  const signRequest = Effect.fnUntraced(function* (
    request: HttpClientRequest.HttpClientRequest,
  ) {
    const signed = yield* Effect.tryPromise({
      try: () =>
        signer.sign(request.url, {
          method: request.method,
          headers: request.headers,
          body:
            request.body._tag === "Uint8Array"
              ? new Uint8Array(request.body.body)
              : null,
        }),
      catch: (cause) => new SigningError({ cause }),
    })
    return HttpClientRequest.setHeaders(request, signed.headers)
  })

  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequestEffect(signRequest),
    HttpClient.retryTransient({
      schedule: Schedule.exponential(100),
      times: 3,
    }),
  )

  const execute = (key: string, request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.mapError((error) =>
        error._tag === "SigningError"
          ? new StorageError({ key, operation: "sign", cause: error.cause })
          : new StorageError({
              key,
              operation: request.method,
              cause: error.reason._tag,
            }),
      ),
    )

  const getObject = Effect.fn("ObjectStore.R2.getObject")(function* (
    key: string,
  ) {
    const response = yield* execute(key, HttpClientRequest.get(url(key)))
    if (response.status === 404) {
      return Option.none<StoredObject>()
    }
    if (response.status !== 200) {
      return yield* new StorageError({
        key,
        operation: "GET",
        status: response.status,
      })
    }
    const buffer = yield* response.arrayBuffer.pipe(
      Effect.mapError(
        (error) =>
          new StorageError({
            key,
            operation: "read object",
            cause: error.reason._tag,
          }),
      ),
    )
    return Option.some({
      bytes: new Uint8Array(buffer),
      etag: response.headers.etag,
    })
  })

  const putObject = Effect.fn("ObjectStore.R2.putObject")(function* (
    key: string,
    bytes: Uint8Array,
    headers: WriteCondition,
  ) {
    const response = yield* execute(
      key,
      HttpClientRequest.put(url(key), {
        headers,
        body: HttpBody.uint8Array(bytes),
      }),
    )
    if (response.status === 412) {
      return false
    }
    if (response.status !== 200) {
      return yield* new StorageError({
        key,
        operation: "PUT",
        status: response.status,
      })
    }
    return true
  })

  return ObjectStore.of({
    getObject,
    putObjectIfAbsent: (key, bytes) =>
      putObject(key, bytes, { "If-None-Match": "*" }),
    putObjectIfMatch: (key, bytes, etag) =>
      putObject(key, bytes, { "If-Match": etag }),
  })
})

export const layerR2 = Layer.effect(ObjectStore, makeR2)
