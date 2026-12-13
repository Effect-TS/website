import { ExternalSource, SourceLocation, sourceUrl } from "./SourceLocation.ts"
import { GitRevision } from "@website/domain/ApiReferenceSnapshot"
import { createHash } from "node:crypto"
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  type PlatformError,
} from "effect"

const text = Schema.optional(Schema.String)
const Example = Schema.Struct({
  language: Schema.Literals(["bash", "javascript", "json", "typescript"]),
  ownerName: Schema.String,
  title: text,
  since: text,
  source: Schema.String,
  sourceUrl: Schema.optional(ExternalSource),
  location: Schema.optional(SourceLocation),
})
export type ApiCodeExample = typeof Example.Type
const documentation = {
  commentHtml: text,
  commentMarkdown: text,
  examples: Schema.Array(Example),
  since: text,
  stability: text,
  sourceUrl: Schema.optional(ExternalSource),
  location: Schema.optional(SourceLocation),
}
const Declaration = Schema.Struct({
  ...documentation,
  anchor: Schema.NonEmptyString,
  category: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  signature: text,
  typeKind: text,
})
export type ApiDeclaration = typeof Declaration.Type

// Project after linking. TypeDoc's numeric ids are only meaningful inside one reflection.
export const ModuleDocument = Schema.Struct({
  ...documentation,
  declarationCount: Schema.Number,
  groups: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      slug: Schema.String,
      declarations: Schema.Array(Declaration),
    }),
  ),
})
export type ModuleDocument = typeof ModuleDocument.Type
export const Digest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ContentHash"))
export type Digest = typeof Digest.Type
export const ModuleDigest = Digest.pipe(Schema.brand("ModuleDigest"))
export type ModuleDigest = typeof ModuleDigest.Type
export const DatasetId = Digest.pipe(Schema.brand("DatasetId"))
export const ModuleEntry = Schema.Struct({
  id: Schema.NonEmptyString,
  digest: ModuleDigest,
  data: Schema.Struct({
    version: Schema.String.check(Schema.isPattern(/^v\d+$/)),
    revision: GitRevision,
    packageSlug: Schema.NonEmptyString,
    packageName: Schema.NonEmptyString,
    packageVersion: Schema.NonEmptyString,
    packageDescription: Schema.String,
    packageNpmUrl: Schema.String,
    packageSourceUrl: Schema.String,
    packageModuleCount: Schema.Number,
    modulePath: Schema.NonEmptyString,
  }),
})
export type ModuleEntry = typeof ModuleEntry.Type

export function digest(bytes: string | Uint8Array) {
  return Digest.make(createHash("sha256").update(bytes).digest("hex"))
}

export class MissingArtifact extends Schema.TaggedError<MissingArtifact>()(
  "MissingArtifact",
  { key: Schema.String },
) {}
export class IntegrityError extends Schema.TaggedError<IntegrityError>()(
  "IntegrityError",
  {
    key: Schema.String,
    expected: Schema.String,
    actual: Schema.String,
  },
) {}

export const verify = Effect.fnUntraced(function* (
  key: string,
  bytes: string | Uint8Array,
  expected: string,
) {
  const actual = digest(bytes)
  if (actual !== expected)
    return yield* new IntegrityError({ key, expected, actual })
})

export class ArtifactStore extends Context.Service<
  ArtifactStore,
  {
    read(
      key: string,
    ): Effect.Effect<Option.Option<string>, PlatformError.PlatformError>
    write(
      key: string,
      bytes: string,
    ): Effect.Effect<void, PlatformError.PlatformError>
  }
>()("@website/api-reference/ArtifactStore") {}

export const makeLocal = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const read = Effect.fnUntraced(function* (key: string) {
    return yield* fs.readFileString(path.join(root, key)).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(Option.none<string>()),
      ),
    )
  })
  const write = Effect.fnUntraced(function* (key: string, bytes: string) {
    const target = path.join(root, key)
    const directory = path.dirname(target)
    yield* fs.makeDirectory(directory, { recursive: true })
    const temp = yield* fs.makeTempFileScoped({ directory })
    yield* fs.writeFileString(temp, bytes)
    yield* fs.rename(temp, target)
  }, Effect.scoped)
  return ArtifactStore.of({ read, write })
})
export const layerLocal = (root: string) =>
  Layer.effect(ArtifactStore, makeLocal(root))

export const objectKey = (hash: ModuleDigest) => `objects/${hash}.json`
export const readVerified = Effect.fnUntraced(function* (
  key: string,
  hash: Digest,
) {
  const store = yield* ArtifactStore
  const bytes = yield* store.read(key)
  if (Option.isNone(bytes)) return yield* new MissingArtifact({ key })
  yield* verify(key, bytes.value, hash)
  return bytes.value
})

export const documentJson = Schema.fromJsonString(ModuleDocument)
const decodeDocument = Schema.decodeEffect(documentJson)

// Visit only link-bearing fields. Never substitute text inside signatures or examples.
function mapDocumentation(
  document: ModuleDocument,
  revision: GitRevision,
  html: (value: string) => string,
): ModuleDocument {
  const source = ({
    location,
  }: {
    readonly location?: SourceLocation | undefined
  }) => (location ? { sourceUrl: sourceUrl(revision, location) } : {})
  const map = (
    value: Pick<ModuleDocument, "examples" | "commentHtml" | "location">,
  ) => ({
    ...source(value),
    commentHtml: value.commentHtml && html(value.commentHtml),
    examples: value.examples.map((example) => ({
      ...example,
      ...source(example),
    })),
  })
  return {
    ...document,
    ...map(document),
    groups: document.groups.map((group) => ({
      ...group,
      declarations: group.declarations.map((declaration) => ({
        ...declaration,
        ...map(declaration),
      })),
    })),
  }
}

export const readDocument = Effect.fn("ApiReference.readDocument")(function* (
  entry: ModuleEntry,
  root = `/docs/${entry.data.version}/api`,
) {
  const document = yield* decodeDocument(
    yield* readVerified(objectKey(entry.digest), entry.digest),
  )
  return mapDocumentation(document, entry.data.revision, (html) =>
    html.replaceAll(`href="/docs/${entry.data.version}/api/`, `href="${root}/`),
  )
})
