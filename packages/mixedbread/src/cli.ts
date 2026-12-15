#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as CliConfig from "effect/cli/CliConfig"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as GlobalFlag from "effect/cli/GlobalFlag"
import { InvalidStoreError } from "./Error.ts"
import { Mixedbread, layer as layerMixedbread } from "./Mixedbread.ts"
import { SearchChanges, layer as layerSearchChanges } from "./SearchChanges.ts"

const pullRequest = Flag.Int("pr").pipe(
  Flag.withDescription("Pull request number that identifies the preview store"),
)

const revision = Flag.String("sha").pipe(
  Flag.withDescription("Git commit SHA associated with the indexed content"),
)

const scope = Flag.Literals("scope", ["all", "markdown", "api-reference"]).pipe(
  Flag.withDefault("all"),
  Flag.withDescription("Content scope to synchronize"),
)

const base = Flag.String("base").pipe(
  Flag.withDescription("Base Git revision to compare"),
)

const head = Flag.String("head").pipe(
  Flag.withDescription("Head Git revision to compare"),
)

const syncCommand = Command.make("sync", {
  pullRequest: Flag.optional(pullRequest),
  revision,
  scope,
}).pipe(
  Command.withDescription(
    "Synchronize a Mixedbread documentation search store",
  ),
  Command.withHandler(({ pullRequest, revision, scope }) =>
    Option.match(pullRequest, {
      onNone: () =>
        Mixedbread.use((mixedbread) =>
          mixedbread.syncProduction(revision, scope),
        ),
      onSome: Effect.fnUntraced(function* (pullRequest) {
        if (scope !== "all") {
          return yield* new InvalidStoreError({
            message: `A preview synchronizes all content; --scope ${scope} is for production`,
          })
        }
        const storeId = yield* Config.String("MXBAI_VECTOR_STORE_ID")
        return yield* Mixedbread.use((mixedbread) =>
          mixedbread.syncPreview({
            kind: "preview",
            pullRequest,
            revision,
            storeId,
          }),
        )
      }),
    }),
  ),
  Command.provide(layerMixedbread),
)

const deleteCommand = Command.make("delete-preview", {
  pullRequest,
}).pipe(
  Command.withDescription("Delete a pull request's Mixedbread preview store"),
  Command.withHandler(({ pullRequest }) =>
    Mixedbread.use((mixedbread) => mixedbread.deleteStore({ pullRequest })),
  ),
  Command.provide(layerMixedbread),
)

const searchChangesCommand = Command.make("search-changes", {
  base,
  head,
}).pipe(
  Command.withDescription(
    "Detect whether a Git diff changes the Mixedbread search index",
  ),
  Command.withHandler(({ base, head }) =>
    SearchChanges.use((searchChanges) =>
      searchChanges.between(base, head),
    ).pipe(Effect.flatMap((changed) => Console.log(String(changed)))),
  ),
  Command.provide(layerSearchChanges),
)

// main's pull_request_target workflow still asks Mixedbread for the stage.
const previewStageCommand = Command.make("preview-stage", { pullRequest }).pipe(
  Command.withHandler(({ pullRequest }) =>
    Number.isSafeInteger(pullRequest) && pullRequest > 0
      ? Console.log(`pr-${pullRequest}`)
      : Effect.fail(
          new InvalidStoreError({ message: "Invalid pull request number" }),
        ),
  ),
)

const indexCommand = Command.make("mixedbread").pipe(
  Command.withDescription("Manage Mixedbread documentation search stores"),
  Command.withSubcommands([
    syncCommand,
    deleteCommand,
    searchChangesCommand,
    previewStageCommand,
  ]),
)

const program = Command.run(indexCommand, { version: "0.0.0" })

const MainLayer = Layer.mergeAll(
  CliConfig.layer({ builtIns: [GlobalFlag.Help] }),
  NodeServices.layer,
  NodeCrypto.layer,
)

program.pipe(Effect.provide(MainLayer), NodeRuntime.runMain)
