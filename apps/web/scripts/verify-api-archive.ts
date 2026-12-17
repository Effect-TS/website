#!/usr/bin/env node

// Checks a plain exported JSON archive before it is published. It reads only
// what the release pointer reaches, so stray files in the output are ignored.
//
//   API_REFERENCE_OUTPUT=<dir> API_REFERENCE_RELEASE=4.2.0 \
//     node apps/web/scripts/verify-api-archive.ts
//
// It does not render pages. Fragments are checked against the ids the module
// view renders: declaration anchors and group slugs.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  type ArchiveDataset,
  type ArchiveObject,
  assetReferences,
  datasetKey,
  decodeArchiveDataset,
  decodeArchiveObject,
  decodeReleasePointer,
  exampleSnippetKey,
  isAssetKey,
  MAX_HIGHLIGHTED_SIGNATURE_LENGTH,
  moduleExampleSnippetKey,
  objectKey,
  parseArchiveRoute,
  releasePointerKey,
  resolveArchiveDocument,
  sha256Hex,
  signatureSnippetKey,
} from "@website/api-reference/ArchiveData"
import * as Domain from "@website/domain/ApiReference"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as ByteSize from "effect/ByteSize"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

export class VerifyArchiveError extends Schema.TaggedError<
  VerifyArchiveError,
  { readonly brand: unique symbol }
>()("VerifyArchiveError", {
  message: Schema.String,
}) {}

export interface VerifyOptions {
  readonly outputDir: string
  readonly release: string
}

export interface VerifySummary {
  readonly channel: string
  readonly release: string
  readonly dataset: string
  readonly modules: number
  readonly objects: number
  readonly snippets: number
  readonly oversizedSignatures: number
  readonly links: number
  readonly assets: ReadonlyArray<string>
}

// Same conventions as link-verification.ts.
const MODULE_REFERENCE = /\bmodule:[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9_$-]+)?/g
const API_HREF = /href="(\/docs\/v\d+\/api(?:[/?#][^"]*)?)"/g

const visibleText = (html: string) =>
  html
    .replace(/<pre\b[\s\S]*?<\/pre>/gi, "")
    .replace(/<code\b[\s\S]*?<\/code>/gi, "")
    .replace(/<[^>]+>/g, "")

const decodeRelease = Schema.decodeEffect(Domain.Release)

export const verifyApiArchive = Effect.fn("verifyApiArchive")(function* (
  options: VerifyOptions,
): Effect.fn.Return<
  VerifySummary,
  VerifyArchiveError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fail = (message: string) => new VerifyArchiveError({ message })

  const release = yield* decodeRelease(options.release).pipe(
    Effect.mapError(() => fail(`Invalid release ${options.release}`)),
  )
  const channel = ReleaseVersion.channelOf(release)
  const root = Domain.apiRoot(channel, release)
  const fileOf = (key: string) => path.join(options.outputDir, key)

  const ioFailure = (key: string) => (error: PlatformError.PlatformError) =>
    fail(
      error.reason._tag === "NotFound"
        ? `Missing ${key}`
        : `Cannot read ${key}: ${error.message}`,
    )
  const readBytes = (key: string) =>
    fs.readFile(fileOf(key)).pipe(Effect.mapError(ioFailure(key)))
  const decodeUtf8 = (key: string, bytes: Uint8Array) =>
    Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => fail(`${key} is not valid UTF-8`),
    })
  const readText = (key: string) =>
    readBytes(key).pipe(Effect.flatMap((bytes) => decodeUtf8(key, bytes)))

  // Hash the raw bytes first, so a corrupt file reports its digest.
  const readVerified = Effect.fnUntraced(function* (
    key: string,
    expected: string,
  ) {
    const bytes = yield* readBytes(key)
    const actual = yield* sha256Hex(bytes).pipe(
      Effect.mapError(() => fail(`Cannot hash ${key}`)),
    )
    if (actual !== expected) {
      return yield* fail(`${key} SHA-256 is ${actual}, expected ${expected}`)
    }
    return yield* decodeUtf8(key, bytes)
  })

  const pointerKey = releasePointerKey(channel, release)
  const pointer = yield* readText(pointerKey).pipe(
    Effect.flatMap(decodeReleasePointer),
    Effect.mapError((error) =>
      error._tag === "VerifyArchiveError"
        ? error
        : fail(`Invalid release pointer ${pointerKey}: ${error.message}`),
    ),
  )
  if (pointer.encoding !== undefined || pointer.layout !== undefined) {
    return yield* fail(
      `${pointerKey} is not a plain export (encoding ${pointer.encoding}, layout ${pointer.layout})`,
    )
  }

  const dKey = datasetKey(pointer.dataset)
  const dataset: ArchiveDataset = yield* readVerified(
    dKey,
    pointer.dataset,
  ).pipe(
    Effect.flatMap(decodeArchiveDataset),
    Effect.mapError((error) =>
      error._tag === "VerifyArchiveError"
        ? error
        : fail(`Invalid dataset ${dKey}: ${error.message}`),
    ),
  )
  if (dataset.channel !== channel || dataset.release !== release) {
    return yield* fail(
      `${dKey} is ${dataset.channel}/${dataset.release}, expected ${channel}/${release}`,
    )
  }

  const digests = [...new Set(Object.values(dataset.objects))]
  const objects = new Map<string, ArchiveObject>()
  yield* Effect.forEach(
    digests,
    (digest) =>
      readVerified(objectKey(digest), digest).pipe(
        Effect.flatMap(decodeArchiveObject),
        Effect.mapError((error) =>
          error._tag === "VerifyArchiveError"
            ? error
            : fail(`Invalid object ${objectKey(digest)}: ${error.message}`),
        ),
        Effect.map((object) => objects.set(digest, object)),
      ),
    { concurrency: 16, discard: true },
  )

  const failures: Array<string> = []
  const packages = new Map<string, number>()
  for (const entry of dataset.entries) {
    const slug = entry.data.packageSlug
    packages.set(slug, (packages.get(slug) ?? 0) + 1)
  }

  // Ids each module page renders, keyed by its release-scoped pathname.
  // Resolving a document rewrites links only, so the raw ids are the same.
  const objectOf = (entry: ArchiveDataset["entries"][number]) => {
    const object = objects.get(dataset.objects[entry.id] ?? "")
    if (object === undefined) {
      throw new Error(`Unreachable: no object for ${entry.id}`)
    }
    return object
  }
  const pages = new Map<string, Set<string> | undefined>([[root, undefined]])
  for (const slug of packages.keys()) {
    pages.set(`${root}/${slug}`, undefined)
  }
  for (const entry of dataset.entries) {
    const ids = new Set<string>()
    for (const group of objectOf(entry).document.groups) {
      ids.add(group.slug)
      for (const declaration of group.declarations) {
        ids.add(declaration.anchor)
      }
    }
    pages.set(`${root}/${entry.data.packageSlug}/${entry.data.modulePath}`, ids)
  }

  let snippetCount = 0
  let oversizedSignatures = 0
  let linkCount = 0
  const assets = new Set<string>()
  // Entries can share an object; count its snippets and signatures once.
  const counted = new Set<string>()

  for (const entry of dataset.entries) {
    const at = entry.id
    const digest = dataset.objects[entry.id] ?? ""
    const countObject = !counted.has(digest)
    counted.add(digest)
    const object = objectOf(entry)
    const snippets = object.snippets
    const document = resolveArchiveDocument(
      object.document,
      entry,
      channel,
      release,
    )
    // The dataset schema already validates slugs and module paths, but the
    // Worker routes through parseArchiveRoute, which also rejects NUL.
    const href = `${root}/${entry.data.packageSlug}/${entry.data.modulePath}`
    const parsed = parseArchiveRoute(href)
    if (
      parsed._tag !== "Valid" ||
      parsed.route.packageSlug !== entry.data.packageSlug ||
      parsed.route.modulePath !== entry.data.modulePath
    ) {
      failures.push(`${at} has no valid archive route (${href})`)
    }
    if (
      packages.get(entry.data.packageSlug) !== entry.data.packageModuleCount
    ) {
      failures.push(
        `${at} packageModuleCount ${entry.data.packageModuleCount} != ${packages.get(entry.data.packageSlug)} modules in the dataset`,
      )
    }

    // Snippets must match what ApiModuleView and ApiDeclaration read.
    const expected = new Set(
      document.examples.map((_, index) => moduleExampleSnippetKey(index)),
    )
    const oversized = new Set<string>()
    const htmls: Array<[string, string | undefined]> = [
      ["module", document.commentHtml],
    ]
    for (const group of document.groups) {
      for (const declaration of group.declarations) {
        htmls.push([declaration.anchor, declaration.commentHtml])
        const signature = declaration.signature ?? ""
        const key = signatureSnippetKey(declaration.anchor)
        if (signature.length > MAX_HIGHLIGHTED_SIGNATURE_LENGTH) {
          if (countObject) oversizedSignatures++
          oversized.add(key)
          if (Object.hasOwn(snippets, key)) {
            failures.push(`${at} has a snippet for oversized signature ${key}`)
          }
        } else if (signature.length > 0) {
          expected.add(key)
        }
        declaration.examples.forEach((_, index) =>
          expected.add(exampleSnippetKey(declaration.anchor, index)),
        )
      }
    }
    for (const key of expected) {
      if (!Object.hasOwn(snippets, key) || snippets[key]?.length === 0) {
        failures.push(`${at} is missing precompiled snippet ${key}`)
      }
    }
    let stylesheet = false
    for (const [key, html] of Object.entries(snippets)) {
      if (countObject) snippetCount++
      if (!expected.has(key) && !oversized.has(key)) {
        failures.push(`${at} has unexpected snippet ${key}`)
      }
      // ArchivePublish accepts the same flat, content-named assets.
      for (const assetKey of assetReferences(html)) {
        const asset = `/${assetKey}`
        if (!isAssetKey(assetKey)) {
          failures.push(
            `${at} snippet ${key} references unpublishable asset ${asset}`,
          )
          continue
        }
        assets.add(asset)
        if (asset.endsWith(".css")) stylesheet = true
      }
    }
    if (Object.keys(snippets).length > 0 && !stylesheet) {
      failures.push(`${at} has snippets but no stylesheet`)
    }

    for (const [owner, html] of htmls) {
      if (html === undefined) continue
      const unresolved = visibleText(html).match(MODULE_REFERENCE)
      if (unresolved !== null) {
        failures.push(
          `${at} ${owner} has unresolved references: ${[...new Set(unresolved)].join(", ")}`,
        )
      }
      for (const match of html.matchAll(API_HREF)) {
        const link = match[1]
        if (link === undefined) continue
        // Route the raw pathname as the Worker does, so encoded separators
        // such as effect%2FOption stay invalid instead of decoding to a page.
        const url = URL.parse(link, "https://effect.website")
        const parsed =
          url === null ? undefined : parseArchiveRoute(url.pathname)
        if (url === null || parsed?._tag === "Invalid") {
          failures.push(`${at} ${owner} has a malformed link ${link}`)
          continue
        }
        // Current docs and other channels are not part of the archive, as in
        // link-verification.ts.
        if (parsed?._tag !== "Valid" || parsed.route.channel !== channel) {
          continue
        }
        const { route } = parsed
        if (route.release !== release) {
          // Another release of this channel would leave the archive.
          failures.push(`${at} ${owner} links to another release ${link}`)
          continue
        }
        linkCount++
        const pathname = [root, route.packageSlug, route.modulePath]
          .filter((segment) => segment !== undefined)
          .join("/")
        if (!pages.has(pathname)) {
          failures.push(`${at} ${owner} links to missing page ${link}`)
          continue
        }
        const fragment = yield* Effect.result(
          Effect.try(() => decodeURIComponent(url.hash.slice(1))),
        )
        if (Result.isFailure(fragment)) {
          failures.push(`${at} ${owner} has a malformed link ${link}`)
          continue
        }
        if (fragment.success.length === 0) continue
        if (!pages.get(pathname)?.has(fragment.success)) {
          failures.push(`${at} ${owner} links to missing fragment ${link}`)
        }
      }
    }
  }

  for (const asset of assets) {
    const key = asset.slice(1)
    const info = yield* fs
      .stat(fileOf(key))
      .pipe(Effect.mapError(ioFailure(key)), Effect.result)
    if (Result.isFailure(info)) {
      failures.push(`Snippets reference ${asset}: ${info.failure.message}`)
    } else if (
      info.success.type !== "File" ||
      ByteSize.toBigInt(info.success.size) === 0n
    ) {
      failures.push(`Snippets reference ${key}, which is not a nonempty file`)
    }
  }

  if (failures.length > 0) {
    return yield* fail(
      `API archive verification failed (${failures.length}):\n${failures
        .slice(0, 50)
        .map((failure) => `- ${failure}`)
        .join(
          "\n",
        )}${failures.length > 50 ? `\n- ...and ${failures.length - 50} more` : ""}`,
    )
  }

  return {
    channel,
    release,
    dataset: pointer.dataset,
    modules: dataset.entries.length,
    objects: digests.length,
    snippets: snippetCount,
    oversizedSignatures,
    links: linkCount,
    assets: [...assets].sort(),
  }
})

if (import.meta.main) {
  Effect.gen(function* () {
    const outputDir = yield* Config.schema(
      Schema.NonEmptyString,
      "API_REFERENCE_OUTPUT",
    )
    const release = yield* Config.schema(
      Schema.NonEmptyString,
      "API_REFERENCE_RELEASE",
    )
    const summary = yield* verifyApiArchive({ outputDir, release })
    yield* Console.log(JSON.stringify(summary, null, 2))
  }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
}
