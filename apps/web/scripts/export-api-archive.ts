#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Digest from "@website/api-reference/Digest"
import * as Domain from "@website/domain/ApiReference"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { exportApiArchive } from "./export-api-archive-lib.ts"

const program = Effect.gen(function* () {
  const storeDir = yield* Config.schema(
    Schema.NonEmptyString,
    "API_REFERENCE_STORE",
  )
  const datasetId = yield* Config.schema(
    Digest.DatasetId,
    "API_REFERENCE_DATASET",
  )
  const release = yield* Config.schema(Domain.Release, "API_REFERENCE_RELEASE")
  const outputDir = yield* Config.schema(
    Schema.NonEmptyString,
    "API_REFERENCE_OUTPUT",
  )
  const summary = yield* exportApiArchive({
    storeDir,
    datasetId,
    release,
    outputDir,
  })
  yield* Console.log(JSON.stringify(summary, null, 2))
})

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
