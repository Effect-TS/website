import * as Artifacts from "@website/api-reference/Artifacts"
import * as Dataset from "@website/api-reference/Dataset"
import * as Digest from "@website/api-reference/Digest"
import * as Domain from "@website/domain/ApiReference"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import {
  createAstroRenderer,
  mergeEcConfigOptions,
  type AstroExpressiveCodeOptions,
  type PartialAstroConfig,
} from "astro-expressive-code"
import { toHtml } from "astro-expressive-code/hast"
import * as Arr from "effect/Array"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import type * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import {
  ARCHIVE_FORMAT,
  datasetKey,
  encodeArchiveDataset,
  encodeArchiveObject,
  encodeReleasePointer,
  exampleSnippetKey,
  MAX_HIGHLIGHTED_SIGNATURE_LENGTH,
  moduleExampleSnippetKey,
  objectKey,
  releasePointerKey,
  signatureSnippetKey,
} from "../src/features/api-reference/archive-data.ts"

export const DEFAULT_ASSETS_DIR = "api-assets"

export class ExportArchiveError extends Schema.TaggedError<
  ExportArchiveError,
  { readonly brand: unique symbol }
>()("ExportArchiveError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface ExportedAsset {
  readonly route: string
  readonly key: string
  readonly content: string
  readonly bytes: number
  readonly digest: Digest.Digest
}

export interface RenderedModuleSnippets {
  readonly snippets: Record<string, string>
  readonly highlightedCount: number
  readonly fallbackCount: number
}

export interface SnippetRenderer {
  readonly assets: ReadonlyArray<ExportedAsset>
  readonly renderModuleSnippets: (
    document: Dataset.ModuleDocument,
    sourceFilePath: string,
  ) => Effect.Effect<RenderedModuleSnippets, ExportArchiveError>
}

export interface ExportOptions {
  readonly storeDir: string
  readonly datasetId: string
  readonly release: string
  readonly outputDir: string
  readonly assetsDir?: string | undefined
  readonly renderer?: SnippetRenderer | undefined
}

export interface ExportSummary {
  readonly channel: string
  readonly release: string
  readonly inputDataset: string
  readonly archiveDataset: Digest.Digest
  readonly pointerKey: string
  readonly datasetKey: string
  readonly moduleCount: number
  readonly uniqueObjectCount: number
  readonly highlightedSnippetCount: number
  readonly fallbackSignatureCount: number
  readonly objectBytes: number
  readonly uniqueObjectBytes: number
  readonly datasetBytes: number
  readonly pointerBytes: number
  readonly assetBytes: number
  readonly totalBytes: number
  readonly largestObject: {
    readonly id: string
    readonly digest: Digest.Digest
    readonly bytes: number
  } | null
  readonly assets: ReadonlyArray<{
    readonly key: string
    readonly route: string
    readonly bytes: number
    readonly digest: Digest.Digest
  }>
  readonly elapsedMs: number
}

const loadWebEcConfig = Effect.fn("exportApiArchive.loadWebEcConfig")(
  function* () {
    const configUrl = new URL("../ec.config.mjs", import.meta.url).href
    const loaded: unknown = yield* Effect.tryPromise({
      try: () => import(configUrl),
      catch: (cause) =>
        new ExportArchiveError({
          message: `Failed to load Expressive Code config from ${configUrl}`,
          cause,
        }),
    })
    if (
      !Predicate.isObject(loaded) ||
      !Predicate.hasProperty(loaded, "default") ||
      !Predicate.isObject(loaded.default)
    ) {
      return yield* new ExportArchiveError({
        message: `Invalid Expressive Code config export at ${configUrl}`,
      })
    }
    const config: AstroExpressiveCodeOptions = loaded.default
    return config
  },
)

export const createSnippetRenderer = Effect.fn(
  "exportApiArchive.createSnippetRenderer",
)(function* (
  assetsDir = DEFAULT_ASSETS_DIR,
): Effect.fn.Return<SnippetRenderer, ExportArchiveError> {
  const webConfig = yield* loadWebEcConfig()
  const ecConfig = mergeEcConfigOptions({}, webConfig)
  const webRoot = new URL("../", import.meta.url)
  const astroConfig: PartialAstroConfig = {
    base: "/",
    root: webRoot,
    srcDir: new URL("./src/", webRoot),
    build: { assets: assetsDir },
  }
  const renderer = yield* Effect.tryPromise({
    try: () => createAstroRenderer({ astroConfig, ecConfig }),
    catch: (cause) =>
      new ExportArchiveError({
        message: "Failed to initialize Expressive Code renderer",
        cause,
      }),
  })
  const tabWidth = ecConfig.tabWidth ?? 2
  const assets: ReadonlyArray<ExportedAsset> = [
    ...renderer.hashedStyles,
    ...renderer.hashedScripts,
  ].map(([route, content]) => ({
    route,
    key: route.replace(/^\/+/, ""),
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    digest: Digest.digest(content),
  }))

  const renderBlock = Effect.fnUntraced(function* (input: {
    readonly code: string
    readonly language: string
    readonly meta: string
    readonly sourceFilePath: string
    readonly groupIndex: number
  }) {
    const normalized =
      tabWidth > 0
        ? input.code.replace(/\t/g, " ".repeat(tabWidth))
        : input.code
    if (normalized.trim().length === 0) {
      return yield* new ExportArchiveError({
        message: `Empty code block in ${input.sourceFilePath}`,
      })
    }
    const { renderedGroupAst, styles } = yield* Effect.tryPromise({
      try: () =>
        renderer.ec.render({
          code: normalized,
          language: input.language,
          meta: input.meta,
          parentDocument: {
            sourceFilePath: input.sourceFilePath,
            positionInDocument: { groupIndex: input.groupIndex },
          },
        }),
      catch: (cause) =>
        new ExportArchiveError({
          message: `Failed to render Expressive Code block in ${input.sourceFilePath}`,
          cause,
        }),
    })
    if (styles.size > 0) {
      const stylesToPrepend = Array.from(styles)
      const firstChild = renderedGroupAst.children[0]
      const firstChildIsStyle =
        firstChild?.type === "element" &&
        (firstChild.tagName === "style" || firstChild.tagName === "link")
      const insertIndex = firstChildIsStyle ? 1 : 0
      renderedGroupAst.children.splice(insertIndex, 0, {
        type: "element",
        tagName: "style",
        properties: {},
        children: [{ type: "text", value: stylesToPrepend.join("") }],
      })
    }
    return toHtml(renderedGroupAst)
  })

  const renderModuleSnippets = Effect.fnUntraced(function* (
    document: Dataset.ModuleDocument,
    sourceFilePath: string,
  ): Effect.fn.Return<RenderedModuleSnippets, ExportArchiveError> {
    const snippets: Record<string, string> = {}
    let groupIndex = 0
    let fallbackCount = 0

    const setSnippet = Effect.fnUntraced(function* (
      key: string,
      value: string,
    ) {
      if (Object.hasOwn(snippets, key)) {
        return yield* new ExportArchiveError({
          message: `Duplicate snippet key ${key} in ${sourceFilePath}`,
        })
      }
      snippets[key] = value
    })

    const renderAndStore = Effect.fnUntraced(function* (
      key: string,
      code: string,
      language: string,
      meta: string,
    ) {
      const html = yield* renderBlock({
        code,
        language,
        meta,
        sourceFilePath,
        groupIndex: groupIndex++,
      })
      yield* setSnippet(key, html)
    })

    for (const [index, example] of document.examples.entries()) {
      yield* renderAndStore(
        moduleExampleSnippetKey(index),
        example.source,
        example.language,
        "showLineNumbers=false",
      )
    }

    for (const group of document.groups) {
      for (const declaration of group.declarations) {
        if (
          declaration.signature !== undefined &&
          declaration.signature.length > 0
        ) {
          if (declaration.signature.length > MAX_HIGHLIGHTED_SIGNATURE_LENGTH) {
            // ApiDeclaration.astro renders the <details> fallback directly from
            // declaration.signature without highlighting, avoiding both Shiki
            // work and duplicating multi-megabyte signatures inside snippets.
            fallbackCount++
          } else {
            yield* renderAndStore(
              signatureSnippetKey(declaration.anchor),
              declaration.signature,
              "typescript",
              "showLineNumbers=false playground=false",
            )
          }
        }
        for (const [index, example] of declaration.examples.entries()) {
          yield* renderAndStore(
            exampleSnippetKey(declaration.anchor, index),
            example.source,
            example.language,
            "showLineNumbers=false",
          )
        }
      }
    }

    return {
      snippets,
      highlightedCount: groupIndex,
      fallbackCount,
    }
  })

  return { assets, renderModuleSnippets }
})

const decodeRelease = Schema.decodeEffect(Domain.Release)

export const exportApiArchive = Effect.fn("exportApiArchive")(function* (
  options: ExportOptions,
): Effect.fn.Return<
  ExportSummary,
  | ExportArchiveError
  | Dataset.ReleaseMismatch
  | Artifacts.ReadError
  | Schema.SchemaError
  | PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const startedAt = yield* Clock.currentTimeMillis
  const release = yield* decodeRelease(options.release)
  const channel = ReleaseVersion.channelOf(release)
  const releaseRoot = Domain.apiRoot(channel, release)
  const renderer =
    options.renderer ??
    (yield* createSnippetRenderer(options.assetsDir ?? DEFAULT_ASSETS_DIR))
  const outputStore = yield* Artifacts.makeLocal(options.outputDir)

  return yield* Effect.gen(function* () {
    const dataset = yield* Dataset.Dataset
    const manifest = yield* dataset.load(options.datasetId)
    const channels = yield* Dataset.releaseChannels(manifest, release)
    const entries = Dataset.moduleEntries(channels)
    if (!Arr.isReadonlyArrayNonEmpty(entries)) {
      return yield* new ExportArchiveError({
        message: `No modules found for release ${release}`,
      })
    }

    let assetBytes = 0
    for (const asset of renderer.assets) {
      yield* outputStore.write(asset.key, asset.content)
      assetBytes += asset.bytes
    }

    const objects: Record<string, Digest.Digest> = {}
    const writtenObjects = new Set<Digest.Digest>()
    let highlightedSnippetCount = 0
    let fallbackSignatureCount = 0
    let objectBytes = 0
    let uniqueObjectBytes = 0
    let largestObject: ExportSummary["largestObject"] = null

    for (const entry of entries) {
      const document = yield* dataset.readDocument(entry, releaseRoot)
      const sourceFilePath = `${releaseRoot}/${entry.data.packageSlug}/${entry.data.modulePath}`
      const rendered = yield* renderer.renderModuleSnippets(
        document,
        sourceFilePath,
      )
      const objectJson = yield* encodeArchiveObject({
        document,
        snippets: rendered.snippets,
      })
      const bytes = Buffer.byteLength(objectJson, "utf8")
      const objectDigest = Digest.digest(objectJson)
      if (!writtenObjects.has(objectDigest)) {
        yield* outputStore.write(objectKey(objectDigest), objectJson)
        writtenObjects.add(objectDigest)
        uniqueObjectBytes += bytes
      }
      objects[entry.id] = objectDigest
      highlightedSnippetCount += rendered.highlightedCount
      fallbackSignatureCount += rendered.fallbackCount
      objectBytes += bytes
      if (!largestObject || bytes > largestObject.bytes) {
        largestObject = { id: entry.id, digest: objectDigest, bytes }
      }
    }

    const datasetJson = yield* encodeArchiveDataset({
      format: ARCHIVE_FORMAT,
      channel,
      release,
      entries,
      objects,
    })
    const datasetBytes = Buffer.byteLength(datasetJson, "utf8")
    const archiveDataset = Digest.digest(datasetJson)
    const archiveDatasetKey = datasetKey(archiveDataset)
    yield* outputStore.write(archiveDatasetKey, datasetJson)

    const pointerJson = yield* encodeReleasePointer({
      format: ARCHIVE_FORMAT,
      dataset: archiveDataset,
    })
    const pointerBytes = Buffer.byteLength(pointerJson, "utf8")
    const archivePointerKey = releasePointerKey(channel, release)
    yield* outputStore.write(archivePointerKey, pointerJson)

    const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt
    return {
      channel,
      release,
      inputDataset: options.datasetId,
      archiveDataset,
      pointerKey: archivePointerKey,
      datasetKey: archiveDatasetKey,
      moduleCount: entries.length,
      uniqueObjectCount: writtenObjects.size,
      highlightedSnippetCount,
      fallbackSignatureCount,
      objectBytes,
      uniqueObjectBytes,
      datasetBytes,
      pointerBytes,
      assetBytes,
      totalBytes: uniqueObjectBytes + datasetBytes + pointerBytes + assetBytes,
      largestObject,
      assets: renderer.assets.map(({ key, route, bytes, digest }) => ({
        key,
        route,
        bytes,
        digest,
      })),
      elapsedMs,
    }
  }).pipe(
    Effect.provide(
      Dataset.layer.pipe(Layer.provide(Artifacts.layerLocal(options.storeDir))),
    ),
  )
})
