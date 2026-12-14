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
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as GlobalFlag from "effect/cli/GlobalFlag"
import * as ObjectStore from "./ObjectStore.ts"
import * as SourceDigest from "./SourceDigest.ts"
import * as Process from "./Process.ts"
import * as Snapshot from "./Snapshot.ts"

const write = Effect.fn("cli.write")(function* (value: string) {
  const stdio = yield* Stdio.Stdio
  yield* Stream.make(value).pipe(Stream.run(stdio.stdout()))
})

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

const idCommand = Command.make("id", { v3, v4, generator }).pipe(
  Command.withDescription("Compute a deterministic snapshot ID"),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const snapshot = yield* Snapshot.Snapshot
      const snapshotId = yield* snapshot.id(identity(flags))
      return yield* write(snapshotId)
    }),
  ),
  Command.provide(Snapshot.layer),
)

const createCommand = Command.make("create", {
  data,
  output,
  v3,
  v4,
  generator,
  websiteRevision,
}).pipe(
  Command.withDescription("Create a snapshot manifest"),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const snapshot = yield* Snapshot.Snapshot
      yield* snapshot.create({
        ...identity(flags),
        data: flags.data,
        output: flags.output,
        websiteRevision: flags.websiteRevision,
      })
    }),
  ),
  Command.provide(Snapshot.layer),
)

const validateCommand = Command.make("validate", {
  data,
  manifest: Flag.String("manifest").pipe(
    Flag.withDescription("Snapshot manifest path"),
  ),
}).pipe(
  Command.withDescription("Validate a snapshot manifest and datasets"),
  Command.withHandler(
    Effect.fnUntraced(function* ({ data, manifest }) {
      const snapshot = yield* Snapshot.Snapshot
      const snapshotId = yield* snapshot.validate(data, manifest)
      return yield* write(snapshotId)
    }),
  ),
  Command.provide(Snapshot.layer),
)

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
      return yield* write(
        `v3=${prepared.v3}\nv4=${prepared.v4}\ngenerator=${prepared.generator}\nid=${prepared.id}\ntag=${prepared.tag}\npublished=${String(prepared.published)}\n`,
      )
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
  Command.withDescription("Create and verify snapshot release assets"),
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

const resolveCommand = Command.make("resolve", {
  repository,
  tag: optionalString("tag", "Requested snapshot release tag"),
}).pipe(
  Command.withDescription("Resolve a published snapshot tag"),
  Command.withHandler(
    Effect.fnUntraced(function* ({ repository, tag }) {
      const snapshot = yield* Snapshot.Snapshot
      const snapshotId = yield* snapshot.resolve(
        repository,
        Option.getOrUndefined(tag),
      )
      return yield* write(snapshotId)
    }),
  ),
  Command.provide(Snapshot.layer),
)

const snapshotCommand = Command.make("snapshot").pipe(
  Command.withDescription("Manage API reference snapshots"),
  Command.withSubcommands([
    idCommand,
    createCommand,
    validateCommand,
    prepareCommand,
    packageCommand,
    publishCommand,
    resolveCommand,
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
    Effect.promise(() => import("./Generate.ts")).pipe(
      Effect.flatMap(({ Generate, layer: layerGenerate }) =>
        Generate.use((generate) =>
          generate.run({
            version: flags.version,
            repository: Option.getOrUndefined(flags.repository),
            output: Option.getOrUndefined(flags.output),
            package: Option.getOrUndefined(flags.package),
          }),
        ).pipe(Effect.provide(layerGenerate)),
      ),
    ),
  ),
)

const compileCommand = Command.make("compile", {
  data,
  output,
  previous: optionalString(
    "previous",
    "Read verified cache hits from a previous compilation",
  ),
}).pipe(
  Command.withDescription("Compile a snapshot into reusable module documents"),
  Command.withHandler(({ data, output, previous }) =>
    Effect.gen(function* () {
      const Compiler = yield* Effect.promise(() => import("./Compiler.ts"))
      const { layerLocal, makeLocal } = yield* Effect.promise(
        () => import("./Artifacts.ts"),
      )
      const cache = Option.isSome(previous)
        ? yield* makeLocal(previous.value)
        : undefined
      const { stats } = yield* Compiler.Compiler.use((compiler) =>
        compiler.compile({ data, previous: cache }),
      ).pipe(
        Effect.provide(Compiler.layer.pipe(Layer.provide(layerLocal(output)))),
      )
      yield* write(JSON.stringify(stats) + "\n")
    }),
  ),
)

const publishRenderCommand = Command.make("publish-render", {
  data,
  version,
}).pipe(
  Command.withDescription("Verify and publish a standalone API render to R2"),
  Command.withHandler(({ data, version }) =>
    Effect.gen(function* () {
      const Publish = yield* Effect.promise(() => import("./Publish.ts"))
      const id = yield* Publish.Publisher.use((publisher) =>
        publisher.publishRender(data, version),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Publish.layer,
            Publish.layerObjectStore,
            Process.layer,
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

const digestCommand = Command.make("digest").pipe(
  Command.withDescription("Print the source digest for a build stage"),
  Command.withSubcommands([
    Command.make("compiler").pipe(
      Command.withHandler(() =>
        SourceDigest.compiler.pipe(
          Effect.flatMap((hash) => write(hash + "\n")),
        ),
      ),
    ),
    Command.make("generator").pipe(
      Command.withHandler(() =>
        SourceDigest.generator.pipe(
          Effect.flatMap((hash) => write(hash + "\n")),
        ),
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
