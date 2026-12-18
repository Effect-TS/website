#!/usr/bin/env node

import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as CliConfig from "effect/cli/CliConfig"
import * as CliError from "effect/cli/CliError"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as GlobalFlag from "effect/cli/GlobalFlag"
import * as ObjectStore from "./ObjectStore.ts"
import * as Digest from "./Digest.ts"
import * as GitHub from "./GitHub.ts"
import * as Snapshot from "./Snapshot.ts"

const write = Effect.fn("cli.write")(function* (value: string) {
  const stdio = yield* Stdio.Stdio
  yield* Stream.make(value).pipe(Stream.run(stdio.stdout()))
})

const writeOutputs = (
  outputs: Readonly<Record<string, string | boolean | undefined>>,
) => Effect.flatMap(Snapshot.formatOutputs(outputs), write)

const optionalString = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional)

const v3 = Flag.String("v3").pipe(
  Flag.withDescription("Full Effect v3 Git commit SHA"),
)
const v4 = Flag.String("v4").pipe(
  Flag.withDescription("Full Effect v4 Git commit SHA"),
)
const generator = optionalString(
  "generator",
  "Generator digest; computed from source files when omitted",
)
const data = Flag.String("data").pipe(
  Flag.withDescription("API reference data directory"),
)
const output = Flag.String("output").pipe(
  Flag.withDescription("Output file or directory"),
)
const websiteRevision = Flag.String("website-revision").pipe(
  Flag.withDescription("Website Git commit SHA"),
)
const repository = Flag.String("repository").pipe(
  Flag.withDescription("GitHub repository in owner/name form"),
)
const expectedId = Flag.String("expected-id").pipe(
  Flag.withDescription("Expected deterministic snapshot ID"),
)

const identity = (flags: {
  readonly v3: string
  readonly v4: string
  readonly generator: Option.Option<string>
}) => ({
  v3: flags.v3,
  v4: flags.v4,
  generator: Option.getOrUndefined(flags.generator),
})

const prepareCommand = Command.make("prepare", {
  eventName: Flag.String("event-name"),
  eventRepository: optionalString("event-repository", "Dispatch repository"),
  eventChannel: optionalString("event-channel", "Dispatch API channel"),
  eventRevision: optionalString("event-revision", "Dispatch Git revision"),
  repository,
  v3: Flag.optional(v3),
  v4: Flag.optional(v4),
  generator,
}).pipe(
  Command.withDescription("Resolve revisions and snapshot release state"),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const snapshot = yield* Snapshot.Snapshot
      const prepared = yield* snapshot.prepare({
        eventName: flags.eventName,
        eventRepository: Option.getOrUndefined(flags.eventRepository),
        eventChannel: Option.getOrUndefined(flags.eventChannel),
        eventRevision: Option.getOrUndefined(flags.eventRevision),
        repository: flags.repository,
        v3: Option.getOrElse(flags.v3, () => ""),
        v4: Option.getOrElse(flags.v4, () => ""),
        generator: Option.getOrUndefined(flags.generator),
      })
      return yield* writeOutputs({
        v3: prepared.v3,
        v4: prepared.v4,
        generator: prepared.generator,
        id: prepared.id,
        tag: prepared.tag,
        published: prepared.published,
        base: prepared.base,
        "active-source": prepared.activeSource,
      })
    }),
  ),
  Command.provide(Snapshot.layer),
)

const packageCommand = Command.make("package", {
  data,
  output,
  v3,
  v4,
  generator,
  websiteRevision,
  expectedId,
}).pipe(
  Command.withDescription("Package snapshot release assets"),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const snapshot = yield* Snapshot.Snapshot
      const snapshotId = yield* snapshot.package({
        ...identity(flags),
        data: flags.data,
        output: flags.output,
        websiteRevision: flags.websiteRevision,
        expectedId: flags.expectedId,
      })
      return yield* write(snapshotId)
    }),
  ),
  Command.provide(Snapshot.layer),
)

const publishCommand = Command.make("publish", {
  repository,
  assets: Flag.String("assets").pipe(
    Flag.withDescription("Snapshot release asset directory"),
  ),
  v3,
  v4,
  generator,
  expectedId,
}).pipe(
  Command.withDescription("Publish snapshot release assets"),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const snapshot = yield* Snapshot.Snapshot
      const snapshotId = yield* snapshot.publish({
        ...identity(flags),
        repository: flags.repository,
        assets: flags.assets,
        expectedId: flags.expectedId,
      })
      return yield* write(snapshotId)
    }),
  ),
  Command.provide(Snapshot.layer),
)

const activeCommand = Command.make("active", {
  repository,
  allowEmpty: Flag.Boolean("allow-empty").pipe(
    Flag.withDescription(
      "Print source=none and an empty tag when no marker or published snapshot exists, instead of failing",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Identify the snapshot production serves, falling back to the latest published one only before any marker exists",
  ),
  Command.withHandler(
    Effect.fnUntraced(function* ({ repository, allowEmpty }) {
      const snapshot = yield* Snapshot.Snapshot
      const active = yield* snapshot.active(repository, { allowEmpty })
      return yield* writeOutputs({
        tag: active.tag,
        source: active.source,
        "website-revision": active.websiteRevision,
      })
    }),
  ),
  Command.provide(Snapshot.layer),
)

const recordActiveCommand = Command.make("record-active", {
  repository,
  tag: Flag.String("tag").pipe(
    Flag.withDescription("Exact published snapshot tag production now serves"),
  ),
  websiteRevision,
}).pipe(
  Command.withDescription(
    "Record the active snapshot after a verified production deployment",
  ),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const snapshot = yield* Snapshot.Snapshot
      const tag = yield* snapshot.recordActive(flags)
      return yield* write(tag)
    }),
  ),
  Command.provide(Snapshot.layer),
)

const archiveTargetsCommand = Command.make("archive-targets", {
  repository,
  tag: Flag.String("tag").pipe(
    Flag.withDescription("Snapshot tag the Publish run deployed"),
  ),
  websiteRevision,
  eventName: Flag.String("event-name").pipe(
    Flag.withDescription("repository_dispatch or workflow_dispatch"),
  ),
  eventChannel: optionalString(
    "event-channel",
    "Dispatched API channel, required for repository_dispatch",
  ),
  productionResult: Flag.String("production-result").pipe(
    Flag.withDescription(
      "Result of the production call, success or failure. After failure, an unrecorded snapshot archives nothing",
    ),
  ),
}).pipe(
  Command.withDescription(
    "After production records a snapshot, print the releases it replaced: recorded, previous, v3 and v4",
  ),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const snapshot = yield* Snapshot.Snapshot
      const targets = yield* snapshot.archiveTargets({
        ...flags,
        eventChannel: Option.getOrUndefined(flags.eventChannel),
      })
      return yield* writeOutputs({
        recorded: targets.recorded,
        previous: targets.previous,
        v3: targets.v3,
        v4: targets.v4,
      })
    }),
  ),
  Command.provide(Snapshot.layer),
)

const action = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.withDefault(""),
  )

const restoreCommand = Command.make("restore", {
  repository,
  data,
  tag: action("tag", "Exact snapshot tag; active snapshot when empty"),
  requireGenerator: action(
    "require-generator",
    "Restore only a snapshot built by this generator digest",
  ),
}).pipe(
  Command.withDescription("Download, verify and extract a published snapshot"),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const snapshot = yield* Snapshot.Snapshot
      const restored = yield* snapshot.restore(flags)
      return yield* writeOutputs({
        restored: restored.restored,
        tag: restored.tag,
      })
    }),
  ),
  Command.provide(Snapshot.layer),
)

const snapshotCommand = Command.make("snapshot").pipe(
  Command.withDescription("Manage API reference snapshots"),
  Command.withSubcommands([
    prepareCommand,
    packageCommand,
    publishCommand,
    activeCommand,
    recordActiveCommand,
    archiveTargetsCommand,
    restoreCommand,
  ]),
)

const version = Flag.String("version")
const generateCommand = Command.make("generate", {
  version,
  repository: optionalString("repo", "Effect repository directory"),
  output: optionalString("out", "Generated data directory"),
  package: optionalString("package", "Generate only one package"),
}).pipe(
  Command.withDescription("Generate an API reference dataset"),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const Generate = yield* Effect.promise(() => import("./Generate.ts"))
      yield* Generate.Generate.use((generate) =>
        generate.run({
          version: flags.version,
          repository: Option.getOrUndefined(flags.repository),
          output: Option.getOrUndefined(flags.output),
          package: Option.getOrUndefined(flags.package),
        }),
      ).pipe(Effect.provide(Generate.layer))
    }),
  ),
)

const compileCommand = Command.make("compile", {
  data,
  output,
  previous: optionalString(
    "previous",
    "Read verified cache hits from a previous compilation",
  ),
  prune: Flag.Boolean("prune").pipe(
    Flag.withDescription(
      "Use the existing output as the previous compilation and keep only the entries this dataset uses",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Compile a snapshot into reusable module documents"),
  Command.withHandler(({ data, output, previous, prune }) =>
    Effect.gen(function* () {
      const Compiler = yield* Effect.promise(() => import("./Compiler.ts"))
      const Artifacts = yield* Effect.promise(() => import("./Artifacts.ts"))
      if (prune && Option.isSome(previous)) {
        return yield* new CliError.UserError({
          cause: "--prune and --previous are mutually exclusive",
        })
      }
      const cache = Option.isSome(previous)
        ? yield* Artifacts.makeLocal(previous.value)
        : undefined
      // Pruning replaces the output only after compilation succeeds.
      const { stats } = prune
        ? yield* Compiler.compilePruned(data, output)
        : yield* Compiler.Compiler.use((compiler) =>
            compiler.compile({ data, previous: cache }),
          ).pipe(
            Effect.provide(
              Compiler.layer.pipe(Layer.provide(Artifacts.layerLocal(output))),
            ),
          )
      yield* write(JSON.stringify(stats) + "\n")
    }),
  ),
)

const publishRenderCommand = Command.make("publish-render", {
  replaceRender: optionalString(
    "replace-render",
    "Repair an archive only if it still has this render ID",
  ),
  data,
  version,
}).pipe(
  Command.withDescription("Verify and publish a standalone API render to R2"),
  Command.withHandler(({ data, version, replaceRender }) =>
    Effect.gen(function* () {
      const Publish = yield* Effect.promise(() => import("./Publish.ts"))
      const id = yield* Publish.Publisher.use((publisher) =>
        publisher.publishRender(
          data,
          version,
          Option.getOrUndefined(replaceRender),
        ),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Publish.layer,
            Publish.layerObjectStore,
            GitHub.layer,
          ).pipe(
            Layer.provide(ObjectStore.layerR2),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
      )
      yield* write(id + "\n")
    }),
  ),
)

const publishArchiveCommand = Command.make("publish-archive", {
  data: Flag.String("data").pipe(
    Flag.withDescription("Plain archive export directory"),
  ),
  release: Flag.String("release").pipe(
    Flag.withDescription("Exact Effect release, such as 4.2.0"),
  ),
  store: Flag.String("store").pipe(
    Flag.withDescription("Compiled API reference store"),
  ),
  dataset: Flag.String("dataset").pipe(
    Flag.withDescription("Compiled dataset ID the export was made from"),
  ),
  replaceDataset: optionalString(
    "replace-dataset",
    "Repair a release only if its pointer still names this archive dataset ID",
  ),
  ifAbsent: Flag.Boolean("if-absent").pipe(
    Flag.withDescription(
      "Publish only when the release has no pointer; keep any valid existing pointer",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Verify and publish a JSON API archive to R2, writing the release pointer last",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.ifAbsent && Option.isSome(flags.replaceDataset)) {
        return yield* new CliError.UserError({
          cause: "--if-absent and --replace-dataset are mutually exclusive",
        })
      }
      const ArchivePublish = yield* Effect.promise(
        () => import("./ArchivePublish.ts"),
      )
      const id = yield* ArchivePublish.ArchivePublisher.use((publisher) =>
        publisher.publishArchive({
          data: flags.data,
          release: flags.release,
          store: flags.store,
          dataset: flags.dataset,
          replaceDataset: Option.getOrUndefined(flags.replaceDataset),
          ifAbsent: flags.ifAbsent,
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ArchivePublish.layer,
            ObjectStore.layerR2,
            GitHub.layer,
          ).pipe(Layer.provide(FetchHttpClient.layer)),
        ),
      )
      yield* write(id + "\n")
    }),
  ),
)

const digestCommand = Command.make("digest").pipe(
  Command.withDescription("Print the source digest for a build stage"),
  Command.withSubcommands([
    Command.make("compiler").pipe(
      Command.withHandler(() =>
        Digest.compiler.pipe(Effect.flatMap((hash) => write(hash + "\n"))),
      ),
    ),
    Command.make("generator").pipe(
      Command.withHandler(() =>
        Digest.generator.pipe(Effect.flatMap((hash) => write(hash + "\n"))),
      ),
    ),
  ]),
)

const indexCommand = Command.make("api-reference").pipe(
  Command.withDescription("Generate and publish Effect API reference data"),
  Command.withSubcommands([
    digestCommand,
    compileCommand,
    publishRenderCommand,
    publishArchiveCommand,
    generateCommand,
    snapshotCommand,
  ]),
)

const program = Command.run(indexCommand, { version: "0.0.0" })
const MainLayer = Layer.mergeAll(
  CliConfig.layer({ builtIns: [GlobalFlag.Help] }),
  NodeServices.layer,
)

program.pipe(Effect.provide(MainLayer), NodeRuntime.runMain)
