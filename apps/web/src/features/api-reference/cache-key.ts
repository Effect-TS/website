import type { ModuleEntry as Entry } from "@website/api-reference/ModuleDocument"
import { digest, sortedRows } from "@/lib/cache-key"

export interface ApiReferenceDigests {
  /** Packages in the mobile switcher. Linked targets are part of the compiled document. */
  readonly symbolIndex: ReadonlyMap<string, string>
  /**
   * Per `${version}/${packageSlug}`. Covers the sidebar tree, the mobile module
   * list, and the package metadata a module page renders.
   */
  readonly packageIndex: ReadonlyMap<string, string>
  /** Covers the v3/v4 version switcher, which looks across both versions. */
  readonly crossVersion: string
}

export const packageIndexKey = (version: string, packageSlug: string): string =>
  `${version}/${packageSlug}`

export function apiReferenceDigests(
  entries: ReadonlyArray<Entry>,
): ApiReferenceDigests {
  const symbolIndex = new Map<string, string>()
  const packageIndex = new Map<string, string>()

  for (const [version, versionEntries] of Map.groupBy(
    entries,
    (entry) => entry.data.version,
  )) {
    symbolIndex.set(
      version,
      digest(
        sortedRows(
          versionEntries.map(({ data }) => [
            data.packageName,
            data.packageSlug,
            data.modulePath,
          ]),
        ),
      ),
    )

    for (const [packageSlug, packageEntries] of Map.groupBy(
      versionEntries,
      (entry) => entry.data.packageSlug,
    )) {
      const first = packageEntries[0]?.data
      packageIndex.set(
        packageIndexKey(version, packageSlug),
        digest({
          modules: sortedRows(
            packageEntries.map(({ data }) => data.modulePath),
          ),
          pkg: [
            first?.packageName,
            first?.packageSlug,
            first?.packageSourceUrl,
          ],
        }),
      )
    }
  }

  return {
    symbolIndex,
    packageIndex,
    crossVersion: digest(
      sortedRows(
        entries.map(
          ({ data }) =>
            `${data.version}/${data.packageSlug}/${data.modulePath}`,
        ),
      ),
    ),
  }
}

/**
 * Digest of everything a package landing page renders about its package, beyond
 * the module list already covered by `packageIndex`.
 */
export const packageMetadataDigest = (entry: Entry["data"]): string =>
  digest([
    entry.packageVersion,
    entry.packageDescription,
    entry.packageNpmUrl,
    entry.packageSourceUrl,
    entry.packageModuleCount,
  ])

/** Digest of everything a version landing page renders about its packages. */
export const versionIndexDigest = (
  entries: ReadonlyArray<Entry>,
  version: string,
): string =>
  digest(
    sortedRows(
      entries
        .filter((entry) => entry.data.version === version)
        .map(({ data }) => [
          data.packageSlug,
          data.packageName,
          data.packageDescription,
          data.packageVersion,
          data.packageModuleCount,
        ]),
    ),
  )
