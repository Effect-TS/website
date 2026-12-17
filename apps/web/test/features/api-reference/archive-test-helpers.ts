import { createHash } from "node:crypto"
import type * as Dataset from "@website/api-reference/Dataset"

export const REVISION_A = "a".repeat(40)
export const REVISION_B = "b".repeat(40)
export const MODULE_DIGEST = "c".repeat(64)

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

export function makeEntry(overrides?: {
  readonly version?: string
  readonly revision?: string
  readonly packageSlug?: string
  readonly packageName?: string
  readonly packageVersion?: string
  readonly packageModuleCount?: number
  readonly modulePath?: string
  readonly id?: string
}): Dataset.ModuleEntry {
  const version = overrides?.version ?? "v4"
  const revision = overrides?.revision ?? REVISION_A
  const packageSlug = overrides?.packageSlug ?? "effect"
  const packageName = overrides?.packageName ?? "effect"
  const modulePath = overrides?.modulePath ?? "Array"
  return {
    id: overrides?.id ?? `${version}/${packageSlug}/${modulePath}`,
    digest: MODULE_DIGEST as Dataset.ModuleEntry["digest"],
    data: {
      version,
      revision: revision as Dataset.ModuleEntry["data"]["revision"],
      packageSlug,
      packageName,
      packageVersion: overrides?.packageVersion ?? "4.2.0",
      packageDescription: `Description for ${packageName}`,
      packageNpmUrl: `https://www.npmjs.com/package/${packageName}`,
      packageSourceUrl: `https://github.com/Effect-TS/effect/tree/${revision}/packages/${packageSlug}`,
      packageModuleCount: overrides?.packageModuleCount ?? 2,
      modulePath,
    },
  }
}

export function makeDocument(
  overrides?: Partial<Dataset.ModuleDocument>,
): Dataset.ModuleDocument {
  return {
    commentHtml:
      '<p>See <a href="/docs/v4/api/effect/Option">Option</a> and <a href="/docs/v4/api/releases/4.2.0/effect/Effect">Effect</a>.</p>',
    examples: [
      {
        language: "typescript",
        ownerName: "Array",
        source: "Array.make(1, 2, 3)",
        location: {
          path: "packages/effect/src/Array.ts",
          line: 12,
          character: 0,
        },
      },
    ],
    location: {
      path: "packages/effect/src/Array.ts",
      line: 1,
      character: 0,
    },
    declarationCount: 1,
    groups: [
      {
        name: "Constructors",
        slug: "constructors",
        declarations: [
          {
            anchor: "make",
            category: "constructors",
            kind: "function",
            name: "make",
            signature:
              "declare const make: <A>(...items: Array<A>) => Array<A>",
            commentHtml:
              '<p>Creates an <a href="/docs/v4/api/effect/Array">Array</a>.</p>',
            examples: [],
            sourceUrl: "https://example.com/external-doc",
          },
        ],
      },
    ],
    ...overrides,
  }
}

export type SeedTarget =
  | Map<string, string>
  | { readonly put: (key: string, value: string) => Promise<unknown> }

async function putEntry(
  target: SeedTarget,
  key: string,
  value: string,
): Promise<void> {
  if (target instanceof Map) {
    target.set(key, value)
  } else {
    await target.put(key, value)
  }
}

export async function seedArchiveRelease(
  target: SeedTarget,
  params?: {
    readonly channel?: string
    readonly release?: string
    readonly entries?: ReadonlyArray<Dataset.ModuleEntry>
    readonly documents?: Readonly<
      Record<
        string,
        {
          readonly document: Dataset.ModuleDocument
          readonly snippets: Readonly<Record<string, string>>
        }
      >
    >
  },
) {
  const channel = params?.channel ?? "v4"
  const release = params?.release ?? "4.2.0"
  const entries = params?.entries ?? [
    makeEntry({ version: channel, packageSlug: "effect", modulePath: "Array" }),
    makeEntry({
      version: channel,
      packageSlug: "effect",
      modulePath: "unstable/http/HttpClient",
    }),
  ]
  const objects: Record<string, string> = {}
  for (const entry of entries) {
    const payload = JSON.stringify(
      params?.documents?.[entry.id] ?? {
        document: makeDocument(),
        snippets: {
          "sig:make": "<pre><code>highlighted</code></pre>",
        },
      },
    )
    const objectDigest = sha256(payload)
    await putEntry(target, `archive/v1/objects/${objectDigest}.json`, payload)
    objects[entry.id] = objectDigest
  }
  const datasetJson = JSON.stringify({
    format: 1,
    channel,
    release,
    entries,
    objects,
  })
  const datasetDigest = sha256(datasetJson)
  await putEntry(
    target,
    `archive/v1/datasets/${datasetDigest}.json`,
    datasetJson,
  )
  await putEntry(
    target,
    `archive/v1/${channel}/${release}.json`,
    JSON.stringify({ format: 1, dataset: datasetDigest }),
  )
  return { channel, release, entries, datasetDigest, objects }
}
