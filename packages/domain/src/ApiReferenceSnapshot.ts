import * as Schema from "effect/Schema"

export const GitRevision = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{40}$/),
).pipe(Schema.brand("GitRevision"))
export type GitRevision = typeof GitRevision.Type

export const SnapshotId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("SnapshotId"))
export type SnapshotId = typeof SnapshotId.Type

export const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/))

export const Manifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  snapshotId: SnapshotId,
  generatedAt: Schema.DateTimeUtcFromString,
  websiteRevision: GitRevision,
  generator: Digest,
  channels: Schema.Struct({
    v3: Schema.Struct({
      revision: GitRevision,
      release: Schema.optional(Schema.NonEmptyString),
    }),
    v4: Schema.Struct({
      revision: GitRevision,
      release: Schema.optional(Schema.NonEmptyString),
    }),
  }),
})

export type Manifest = typeof Manifest.Type
