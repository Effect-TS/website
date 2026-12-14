import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Effect from "effect/Effect"
import * as SourceDigest from "../src/SourceDigest.ts"

layer(NodeServices.layer)("SourceDigest", (it) => {
  it.effect(
    "tracks cycles, re-exports, type imports and the lockfile, ignoring unrelated files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped()
        const root = yield* path.toFileUrl(dir)
        const write = (file: string, source: string) =>
          fs.writeFileString(path.join(dir, file), source)
        yield* write("pnpm-lock.yaml", "one")
        yield* write("entry.ts", 'export * from "./child.ts"')
        yield* write("child.ts", 'import type { T } from "./types.ts"')
        yield* write("types.ts", 'import "./entry.ts"; export type T = number')
        const read = SourceDigest.sourceDigest(["entry.ts"], root)
        const first = yield* read
        yield* write("other.ts", "export const unrelated = 1")
        assert.equal(yield* read, first)
        yield* write("types.ts", "export type T = string")
        const second = yield* read
        assert.notEqual(second, first)
        yield* write("pnpm-lock.yaml", "two")
        assert.notEqual(yield* read, second)
        yield* write("child.ts", 'import "./missing.ts"')
        assert.isTrue(yield* Effect.isFailure(read))
      }),
  )
})
