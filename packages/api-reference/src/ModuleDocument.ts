import * as ApiReference from "@website/domain/ApiReference"
import * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import * as Schema from "effect/Schema"
import * as Digest from "./Digest.ts"
import * as SourceLocation from "./SourceLocation.ts"

const text = Schema.optional(Schema.String)
const Example = Schema.Struct({
  language: Schema.Literals(["bash", "javascript", "json", "typescript"]),
  ownerName: Schema.String,
  title: text,
  since: text,
  source: Schema.String,
  sourceUrl: Schema.optional(SourceLocation.ExternalSource),
  location: Schema.optional(SourceLocation.SourceLocation),
})

export type ApiCodeExample = typeof Example.Type
const documentation = {
  commentHtml: text,
  commentMarkdown: text,
  examples: Schema.Array(Example),
  since: text,
  stability: text,
  sourceUrl: Schema.optional(SourceLocation.ExternalSource),
  location: Schema.optional(SourceLocation.SourceLocation),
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
  declarationCount: Schema.Finite,
  groups: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      slug: Schema.String,
      declarations: Schema.Array(Declaration),
    }),
  ),
})

export type ModuleDocument = typeof ModuleDocument.Type
export const ModuleEntry = Schema.Struct({
  id: Schema.NonEmptyString,
  digest: Digest.ModuleDigest,
  data: Schema.Struct({
    version: ApiReference.Version,
    revision: Snapshot.GitRevision,
    packageSlug: ApiReference.PackageSlug,
    packageName: Schema.NonEmptyString,
    packageVersion: Schema.NonEmptyString,
    packageDescription: Schema.String,
    packageNpmUrl: Schema.String,
    packageSourceUrl: Schema.String,
    packageModuleCount: Schema.Finite,
    modulePath: ApiReference.ModulePath,
  }),
})

export type ModuleEntry = typeof ModuleEntry.Type

// Visit only link-bearing fields. Never substitute text inside signatures or examples.
export function mapDocumentation(
  document: ModuleDocument,
  revision: Snapshot.GitRevision,
  html: (value: string) => string,
): ModuleDocument {
  const source = ({
    location,
  }: {
    readonly location?: SourceLocation.SourceLocation | undefined
  }) =>
    location ? { sourceUrl: SourceLocation.sourceUrl(revision, location) } : {}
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

export const documentJson = Schema.fromJsonString(ModuleDocument)
