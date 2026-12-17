import * as NodeServices from "@effect/platform-node/NodeServices"
import * as ArchivePublish from "@website/api-reference/ArchivePublish"
import * as Artifacts from "@website/api-reference/Artifacts"
import * as Dataset from "@website/api-reference/Dataset"
import * as Digest from "@website/api-reference/Digest"
import * as GitHub from "@website/api-reference/GitHub"
import * as ObjectStore from "@website/api-reference/ObjectStore"
import { CommandRunner } from "@website/api-reference/Process"
import * as Domain from "@website/domain/ApiReference"
import * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import { assert, beforeAll, describe, test } from "vite-plus/test"
import {
  createSnippetRenderer,
  exportApiArchive,
  type SnippetRenderer,
} from "../../../scripts/export-api-archive-lib.ts"
import {
  ARCHIVE_FORMAT,
  MAX_HIGHLIGHTED_SIGNATURE_LENGTH,
  datasetKey,
  decodeArchiveDataset,
  decodeArchiveObject,
  decodeReleasePointer,
  modulePathKey,
  objectKey,
  releasePointerKey,
} from "../../../src/features/api-reference/archive-data.ts"
import {
  serveArchive,
  type ArchivePage,
} from "../../../src/features/api-reference/archive.ts"

const revisionV4 = Snapshot.GitRevision.make("b".repeat(40))
const revisionV3 = Snapshot.GitRevision.make("a".repeat(40))

const encodeDocument = Schema.encodeEffect(Dataset.documentJson)

const runWithNode = <A, E>(
  effect: Effect.Effect<A, E, NodeServices.NodeServices>,
) => Effect.runPromise(Effect.provide(effect, NodeServices.layer))

interface FixtureModule {
  readonly version: "v3" | "v4"
  readonly packageName: string
  readonly packageSlug: string
  readonly packageVersion: string
  readonly modulePath: string
  readonly document: Dataset.ModuleDocument
}

const createCompiledStore = Effect.fn("test.createCompiledStore")(function* (
  storeDir: string,
  modules: ReadonlyArray<FixtureModule>,
) {
  const storeLayer = Artifacts.layerLocal(storeDir)
  const datasetLayer = Dataset.layer.pipe(Layer.provide(storeLayer))
  return yield* Effect.gen(function* () {
    const store = yield* Artifacts.ArtifactStore
    const dataset = yield* Dataset.Dataset
    const compiled: Array<Dataset.CompiledModule> = []
    for (const item of modules) {
      const json = yield* encodeDocument(item.document)
      const digest = Digest.ModuleDigest.make(Digest.digest(json))
      yield* store.write(Artifacts.objectKey(digest), json)
      const revision = item.version === "v4" ? revisionV4 : revisionV3
      compiled.push({
        digest,
        packageSource: { directory: `packages/${item.packageSlug}` },
        data: {
          version: item.version,
          revision,
          packageName: item.packageName,
          packageSlug: item.packageSlug,
          packageVersion: item.packageVersion,
          packageDescription: `${item.packageName} description`,
          packageModuleCount: modules.filter(
            (m) =>
              m.version === item.version && m.packageSlug === item.packageSlug,
          ).length,
          packageNpmUrl: `https://www.npmjs.com/package/${item.packageName}`,
          packageSourceUrl: Domain.packageSourceUrl(revision, {
            directory: `packages/${item.packageSlug}`,
          }),
          modulePath: item.modulePath,
          exportPath: `./${item.modulePath}`,
          sourcePath: `src/${item.modulePath}.ts`,
          reflectionPath: `${item.modulePath}.json`,
          reflectionDigest: digest,
          typedocSchemaVersion: "2.0",
        },
      })
    }
    return yield* dataset.save(compiled)
  }).pipe(Effect.provide(Layer.merge(storeLayer, datasetLayer)))
})

const largeSignature =
  "declare const Huge: Record<" +
  `"${"x".repeat(MAX_HIGHLIGHTED_SIGNATURE_LENGTH)}", string & number>`

/** Two v4 modules, one with a signature too large to highlight, plus a v3 module the v4 export skips. */
const releaseModules: ReadonlyArray<FixtureModule> = [
  {
    version: "v3",
    packageName: "effect",
    packageSlug: "effect",
    packageVersion: "3.22.6",
    modulePath: "Option",
    document: {
      declarationCount: 0,
      examples: [],
      groups: [],
    },
  },
  {
    version: "v4",
    packageName: "effect",
    packageSlug: "effect",
    packageVersion: "4.2.0",
    modulePath: "Option",
    document: {
      commentHtml:
        '<p>See <a href="/docs/v4/api/effect/Either#right">Either</a>.</p>',
      location: {
        path: "packages/effect/src/Option.ts",
        line: 1,
        character: 0,
      },
      examples: [
        {
          language: "typescript",
          ownerName: "Option",
          title: "Module usage",
          source: 'import { Option } from "effect"\nconst a = Option.some(1)',
          location: {
            path: "packages/effect/src/Option.ts",
            line: 5,
            character: 0,
          },
        },
      ],
      declarationCount: 2,
      groups: [
        {
          name: "constructors",
          slug: "constructors",
          declarations: [
            {
              anchor: "some",
              category: "constructors",
              kind: "function",
              name: "some",
              signature: "declare const some: <A>(value: A) => Option<A>",
              commentHtml:
                '<p>Wraps a value. See <a href="/docs/v4/api/effect/Option#none">none</a>.</p>',
              location: {
                path: "packages/effect/src/Option.ts",
                line: 42,
                character: 0,
              },
              examples: [
                {
                  language: "typescript",
                  ownerName: "some",
                  source: "const value = Option.some(42)",
                },
                {
                  language: "bash",
                  ownerName: "some",
                  source: "pnpm add effect",
                },
              ],
            },
            {
              anchor: "no-sig",
              category: "constructors",
              kind: "type",
              name: "NoSig",
              examples: [],
            },
          ],
        },
      ],
    },
  },
  {
    version: "v4",
    packageName: "effect",
    packageSlug: "effect",
    packageVersion: "4.2.0",
    modulePath: "BigCodec",
    document: {
      examples: [],
      declarationCount: 2,
      groups: [
        {
          name: "models",
          slug: "models",
          declarations: [
            {
              anchor: "Huge-variable",
              category: "models",
              kind: "variable",
              name: "Huge",
              signature: largeSignature,
              examples: [
                {
                  language: "typescript",
                  ownerName: "Huge",
                  source: "const ok = 1",
                },
              ],
            },
            {
              anchor: "Small-variable",
              category: "models",
              kind: "variable",
              name: "Small",
              signature: "declare const Small: number",
              examples: [],
            },
          ],
        },
      ],
    },
  },
]

describe("export-api-archive", () => {
  let sharedRenderer: SnippetRenderer

  beforeAll(async () => {
    sharedRenderer = await Effect.runPromise(createSnippetRenderer())
  }, 30_000)

  test("exports release-resolved documents, Expressive Code snippets, assets, and content-addressed indexes", async () => {
    await runWithNode(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "api-archive-export-",
          })
          const storeDir = path.join(root, "store")
          const outputDir = path.join(root, "out")

          const stored = yield* createCompiledStore(storeDir, releaseModules)

          const summary = yield* exportApiArchive({
            storeDir,
            datasetId: stored.id,
            release: "4.2.0",
            outputDir,
            renderer: sharedRenderer,
          })

          assert.equal(summary.channel, "v4")
          assert.equal(summary.release, "4.2.0")
          assert.equal(summary.moduleCount, 2)
          assert.equal(summary.uniqueObjectCount, 2)
          assert.equal(summary.highlightedSnippetCount, 6)
          assert.equal(summary.fallbackSignatureCount, 1)

          // Pointer file matches contract and points to exact SHA-256 of index bytes.
          const expectedPointerKey = releasePointerKey("v4", "4.2.0")
          assert.equal(summary.pointerKey, expectedPointerKey)
          const pointerRaw = yield* fs.readFileString(
            path.join(outputDir, expectedPointerKey),
          )
          const pointer = yield* decodeReleasePointer(pointerRaw)
          assert.equal(pointer.format, ARCHIVE_FORMAT)
          assert.equal(pointer.dataset, summary.archiveDataset)

          const expectedDatasetKey = datasetKey(pointer.dataset)
          assert.equal(summary.datasetKey, expectedDatasetKey)
          const datasetRaw = yield* fs.readFileString(
            path.join(outputDir, expectedDatasetKey),
          )
          assert.equal(Digest.digest(datasetRaw), pointer.dataset)

          const index = yield* decodeArchiveDataset(datasetRaw)
          assert.equal(index.format, ARCHIVE_FORMAT)
          assert.equal(index.channel, "v4")
          assert.equal(index.release, "4.2.0")
          assert.deepEqual(
            index.entries.map((entry) => entry.id),
            ["v4/effect/Option", "v4/effect/BigCodec"],
          )

          // Verify CSS & JS assets were emitted to output root mirroring R2 keys.
          const cssAsset = summary.assets.find((a) => a.key.endsWith(".css"))
          const jsAsset = summary.assets.find((a) => a.key.endsWith(".js"))
          assert.isDefined(cssAsset)
          assert.isDefined(jsAsset)
          const cssOnDisk = yield* fs.readFileString(
            path.join(outputDir, cssAsset.key),
          )
          const jsOnDisk = yield* fs.readFileString(
            path.join(outputDir, jsAsset.key),
          )
          assert.equal(Digest.digest(cssOnDisk), cssAsset.digest)
          assert.equal(Digest.digest(jsOnDisk), jsAsset.digest)
          assert.include(cssOnDisk, "[data-theme='dark']")
          assert.include(jsOnDisk, "copy-js-module")

          // Verify Option module object: release-resolved links, sourceUrls, snippet keys & EC HTML.
          const optionDigest = index.objects["v4/effect/Option"]
          assert.isDefined(optionDigest)
          const optionRaw = yield* fs.readFileString(
            path.join(outputDir, objectKey(optionDigest)),
          )
          assert.equal(Digest.digest(optionRaw), optionDigest)
          const optionObj = yield* decodeArchiveObject(optionRaw)

          assert.equal(
            optionObj.document.commentHtml,
            '<p>See <a href="/docs/v4/api/releases/4.2.0/effect/Either#right">Either</a>.</p>',
          )
          assert.equal(
            optionObj.document.sourceUrl,
            `https://github.com/Effect-TS/effect/blob/${revisionV4}/packages/effect/src/Option.ts#L1`,
          )
          assert.equal(
            optionObj.document.examples[0].sourceUrl,
            `https://github.com/Effect-TS/effect/blob/${revisionV4}/packages/effect/src/Option.ts#L5`,
          )
          assert.equal(
            optionObj.document.groups[0].declarations[0].commentHtml,
            '<p>Wraps a value. See <a href="/docs/v4/api/releases/4.2.0/effect/Option#none">none</a>.</p>',
          )
          assert.equal(
            optionObj.document.groups[0].declarations[0].sourceUrl,
            `https://github.com/Effect-TS/effect/blob/${revisionV4}/packages/effect/src/Option.ts#L42`,
          )

          assert.deepEqual(Object.keys(optionObj.snippets), [
            "module:0",
            "signature:some",
            "example:some:0",
            "example:some:1",
          ])
          assert.notProperty(optionObj.snippets, "signature:no-sig")

          // Only the first EC block in Option (module:0) injects stylesheet + script tags.
          const mod0 = optionObj.snippets["module:0"]
          assert.include(mod0, 'class="expressive-code"')
          assert.include(mod0, `href="${cssAsset.route}"`)
          assert.include(mod0, `src="${jsAsset.route}"`)

          const sigSome = optionObj.snippets["signature:some"]
          assert.include(sigSome, 'class="expressive-code"')
          assert.include(sigSome, 'data-language="typescript"')
          assert.notInclude(sigSome, cssAsset.route)
          assert.notInclude(sigSome, jsAsset.route)

          const exBash = optionObj.snippets["example:some:1"]
          assert.include(exBash, 'data-language="bash"')
          assert.notInclude(exBash, cssAsset.route)

          // Verify BigCodec: >100,000 signature skips highlighting (ApiDeclaration renders <details> fallback from document.signature) and preserves groupIndex=0 for first EC block.
          const bigDigest = index.objects["v4/effect/BigCodec"]
          assert.isDefined(bigDigest)
          const bigRaw = yield* fs.readFileString(
            path.join(outputDir, objectKey(bigDigest)),
          )
          assert.equal(Digest.digest(bigRaw), bigDigest)
          const bigObj = yield* decodeArchiveObject(bigRaw)

          assert.notProperty(bigObj.snippets, "signature:Huge-variable")
          assert.equal(
            bigObj.document.groups[0].declarations[0].signature,
            largeSignature,
          )

          // Because Huge skipped highlighting, example:Huge-variable:0 is the first EC block and gets CSS/JS links.
          const firstEcInBig = bigObj.snippets["example:Huge-variable:0"]
          assert.include(firstEcInBig, `href="${cssAsset.route}"`)
          assert.include(firstEcInBig, `src="${jsAsset.route}"`)

          const secondEcInBig = bigObj.snippets["signature:Small-variable"]
          assert.include(secondEcInBig, 'class="expressive-code"')
          assert.notInclude(secondEcInBig, cssAsset.route)

          // Re-running into a fresh output directory produces identical content-addressed digests.
          const outputDir2 = path.join(root, "out-2")
          const summary2 = yield* exportApiArchive({
            storeDir,
            datasetId: stored.id,
            release: "4.2.0",
            outputDir: outputDir2,
            renderer: sharedRenderer,
          })
          assert.equal(summary2.archiveDataset, summary.archiveDataset)
        }),
      ),
    )
  })

  test("publishes the export as gzip by-path objects that serveArchive renders", async () => {
    await runWithNode(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "api-archive-publish-",
          })
          const storeDir = path.join(root, "store")
          const outputDir = path.join(root, "out")
          const stored = yield* createCompiledStore(storeDir, releaseModules)
          const summary = yield* exportApiArchive({
            storeDir,
            datasetId: stored.id,
            release: "4.2.0",
            outputDir,
            renderer: sharedRenderer,
          })

          // In-memory R2 and a git runner that resolves the release tag to the fixture revision.
          const r2 = new Map<string, Uint8Array>()
          const objectStore = ObjectStore.ObjectStore.of({
            getObject: (key) =>
              Effect.sync(() =>
                Option.map(Option.fromUndefinedOr(r2.get(key)), (bytes) => ({
                  bytes,
                  etag: `"${key}"`,
                })),
              ),
            putObjectIfAbsent: (key, bytes) =>
              Effect.sync(() => {
                if (r2.has(key)) {
                  return false
                }
                r2.set(key, bytes)
                return true
              }),
            putObjectIfMatch: () => Effect.succeed(false),
          })
          const runner = yield* CommandRunner.make
          const github = yield* GitHub.GitHub.make.pipe(
            Effect.provideService(CommandRunner, {
              ...runner,
              run: () =>
                Effect.succeed(`${revisionV4}\trefs/tags/effect@4.2.0\n`),
            }),
          )
          const publisher = yield* ArchivePublish.ArchivePublisher.pipe(
            Effect.provide(ArchivePublish.layer),
          )
          const published = yield* publisher
            .publishArchive({
              data: outputDir,
              release: "4.2.0",
              store: storeDir,
              dataset: stored.id,
            })
            .pipe(
              Effect.provideService(ObjectStore.ObjectStore, objectStore),
              Effect.provideService(GitHub.GitHub, github),
            )
          assert.equal(published, summary.archiveDataset)

          const pointer = yield* decodeReleasePointer(
            new TextDecoder().decode(r2.get(summary.pointerKey)),
          )
          assert.equal(pointer.encoding, "gzip")
          assert.equal(pointer.layout, "by-path")
          const moduleKey = modulePathKey(published, "v4/effect/Option") + ".gz"
          assert.isTrue(r2.has(moduleKey))

          const reads: Array<string> = []
          const pages: Array<ArchivePage> = []
          const response = yield* Effect.promise(() =>
            serveArchive(
              {
                get: async (key) => {
                  reads.push(key)
                  const bytes = r2.get(key)
                  return bytes ? new Response(new Uint8Array(bytes)) : null
                },
              },
              new Request(
                "https://effect.website/docs/v4/api/releases/4.2.0/effect/Option",
              ),
              async (page) => {
                pages.push(page)
                return new Response(page.snippets?.["signature:some"])
              },
            ),
          )
          assert.equal(response?.status, 200)
          assert.include(
            response?.headers.get("server-timing") ?? "",
            "desc=gzip-by-path",
          )
          assert.include(reads, moduleKey)
          assert.isFalse(reads.some((key) => key.includes("/objects/")))
          assert.equal(
            pages[0]?.document?.groups[0]?.declarations[0]?.commentHtml,
            '<p>Wraps a value. See <a href="/docs/v4/api/releases/4.2.0/effect/Option#none">none</a>.</p>',
          )
          const html = yield* Effect.promise(
            async () => (await response?.text()) ?? "",
          )
          assert.include(html, 'class="expressive-code"')
          assert.include(html, 'data-language="typescript"')
        }),
      ),
    )
  })

  test("fails when release mismatches or stored compiled module is corrupted", async () => {
    await runWithNode(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "api-archive-errors-",
          })
          const storeDir = path.join(root, "store")
          const outputDir = path.join(root, "out")

          const stored = yield* createCompiledStore(storeDir, [
            {
              version: "v4",
              packageName: "effect",
              packageSlug: "effect",
              packageVersion: "4.2.0",
              modulePath: "Option",
              document: {
                declarationCount: 0,
                examples: [],
                groups: [],
              },
            },
          ])

          const mismatch = yield* Effect.flip(
            exportApiArchive({
              storeDir,
              datasetId: stored.id,
              release: "4.9.9",
              outputDir,
              renderer: sharedRenderer,
            }),
          )
          assert.equal(mismatch._tag, "ReleaseMismatch")

          // Corrupt the compiled object bytes to ensure Dataset.readDocument verification triggers.
          const moduleDigest =
            stored.manifest.channels["v4"].packages[0].modules[0].digest
          yield* fs.writeFileString(
            path.join(storeDir, Artifacts.objectKey(moduleDigest)),
            '{"tampered":true}',
          )
          const integrity = yield* Effect.flip(
            exportApiArchive({
              storeDir,
              datasetId: stored.id,
              release: "4.2.0",
              outputDir,
              renderer: sharedRenderer,
            }),
          )
          assert.equal(integrity._tag, "IntegrityError")
        }),
      ),
    )
  })
})
