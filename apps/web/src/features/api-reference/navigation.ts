import type * as Dataset from "@website/api-reference/Dataset"
import * as ApiReference from "@website/domain/ApiReference"
import * as Versions from "@/lib/versions"

type ModuleEntry = Dataset.ModuleEntry
type PackageEntries = [ModuleEntry, ...Array<ModuleEntry>]

interface NavigationSection {
  readonly label: string | undefined
  readonly groups: ReadonlyArray<[string, Array<ModuleEntry>]>
}

interface PackageNavigation {
  readonly sections: ReadonlyArray<NavigationSection>
  readonly mobilePackages: ReadonlyArray<{
    readonly href: string
    readonly label: string
    readonly selected: boolean
  }>
  readonly sorted: ReadonlyArray<ModuleEntry>
  readonly href: (entry: ModuleEntry) => string
  readonly count: number
}

export function groupName(group: string) {
  return group
    .replace("unstable/", "")
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

export function moduleName(path: string, group: string) {
  const prefix = group + "/"
  return group !== "core" && path.startsWith(prefix)
    ? path.slice(prefix.length)
    : path
}

function section({ data }: ModuleEntry) {
  const parts = data.modulePath.split("/")
  if (data.packageName === "effect" && parts[0] === "unstable") {
    return "unstable/" + (parts[1] ?? "other")
  }
  return parts.length === 1 ? "core" : (parts[0] ?? "core")
}

function packageNavigation(
  entries: PackageEntries,
  channel: ReadonlyArray<ModuleEntry["data"]>,
  release?: string,
): PackageNavigation {
  const sorted = entries.toSorted((a, b) =>
    a.data.modulePath.localeCompare(b.data.modulePath),
  )
  const groups = [...Map.groupBy(sorted, section)]
  const sections = [
    {
      label: undefined,
      groups: groups.filter(([name]) => !name.startsWith("unstable/")),
    },
    {
      label: "Unstable",
      groups: groups.filter(([name]) => name.startsWith("unstable/")),
    },
  ].filter((s) => s.groups.length)
  const { version, packageSlug } = entries[0].data
  const base = ApiReference.apiRoot(version, release)
  const href = (entry: ModuleEntry) =>
    base + "/" + packageSlug + "/" + entry.data.modulePath
  const mobilePackages = channel
    .map((data) => ({
      href: base + "/" + data.packageSlug,
      label: data.packageName.replace("@effect/", ""),
      selected: data.packageSlug === packageSlug,
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
  return { sections, mobilePackages, sorted, href, count: groups.length }
}

/** Build the shared package lists once. Only selection and expanded groups vary per page. */
export function navigationIndex(
  entries: ReadonlyArray<ModuleEntry>,
  release?: string,
) {
  const ids = new Set<string>()
  const packages = new Map<string, PackageEntries>()
  for (const entry of entries) {
    ids.add(entry.id)
    const key = entry.data.version + "/" + entry.data.packageSlug
    const group = packages.get(key)
    if (group) {
      group.push(entry)
    } else {
      packages.set(key, [entry])
    }
  }
  const channels = Map.groupBy(
    Array.from(packages.values(), (group) => group[0].data),
    (data) => data.version,
  )
  const models = new Map<string, PackageNavigation>()
  for (const [key, group] of packages) {
    const channel = channels.get(group[0].data.version)
    if (!channel) {
      throw new Error("Missing API channel for " + key)
    }
    models.set(key, packageNavigation(group, channel, release))
  }

  function navigation(version: string, slug: string, active?: ModuleEntry) {
    const key = version + "/" + slug
    const model = models.get(key)
    if (!model) {
      throw new Error("Missing API package " + key)
    }
    const { sections, sorted, mobilePackages, href, count } = model
    const sidebarSections = sections.map(({ label, groups }) => ({
      label,
      groups: groups.map(([group, modules]) => ({
        name: groupName(group),
        open: active
          ? modules.some((entry) => entry.id === active.id)
          : count === 1 || modules.length === 1,
        links: modules.map((entry) => ({
          href: href(entry),
          label: moduleName(entry.data.modulePath, group),
          active: entry.id === active?.id,
        })),
      })),
    }))
    const mobileModules = [
      ...(active
        ? []
        : [{ disabled: true, href: "", label: "Modules", selected: true }]),
      ...sorted.map((entry) => ({
        href: href(entry),
        label: entry.data.modulePath,
        selected: entry.id === active?.id,
      })),
    ]
    const versionLinks = Versions.docsVersionLinks(version, (target) => {
      const key = target + "/" + slug
      const suffix = active ? "/" + active.data.modulePath : ""
      const available = active ? ids.has(key + suffix) : packages.has(key)
      return (
        ApiReference.apiRoot(target) + (available ? "/" + slug + suffix : "")
      )
    })
    return {
      sections,
      sidebarSections,
      mobilePackages,
      mobileModules,
      versionLinks,
    }
  }
  return { packages, navigation }
}

// A verified archive index reuses the same entries until the release pointer changes.
// Keep the derived navigation only as long as that index is reachable.
const archiveModels = new WeakMap<
  ReadonlyArray<ModuleEntry>,
  { release: string; index: ReturnType<typeof navigationIndex> }
>()

export function archiveNavigation(
  entries: ReadonlyArray<ModuleEntry>,
  release: string,
) {
  const cached = archiveModels.get(entries)
  if (cached?.release === release) {
    return cached.index
  }
  const index = navigationIndex(entries, release)
  archiveModels.set(entries, { release, index })
  return index
}

/**
 * Each channel's latest release, read from its `effect` package, for the
 * version picker. An archive build only knows its own release, not the latest.
 */
export function currentReleases(
  entries: ReadonlyArray<ModuleEntry>,
  release: string | undefined,
): Readonly<Record<string, string>> {
  if (release !== undefined) {
    return {}
  }
  return Object.fromEntries(
    entries
      .filter(({ data }) => data.packageName === "effect")
      .map(({ data }) => [data.version, data.packageVersion]),
  )
}
