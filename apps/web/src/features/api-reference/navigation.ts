import type { ModuleEntry } from "@website/api-reference/ModuleDocument"
import { apiRoot } from "@website/api-reference/Release"
import { docsVersionLinks } from "@/lib/versions"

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

export function navigationIndex(
  entries: ReadonlyArray<ModuleEntry>,
  release?: string,
) {
  const ids = new Set(entries.map((entry) => entry.id))
  const packages = Map.groupBy(
    entries,
    (e) => e.data.version + "/" + e.data.packageSlug,
  )
  const channels = Map.groupBy(
    [...packages.values()].map((group) => group[0]!.data),
    (data) => data.version,
  )
  const models = new Map(
    [...packages].map(([key, entries]) => {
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
      const { version, packageSlug } = sorted[0]!.data
      const base = apiRoot(version, release)
      const href = (entry: ModuleEntry) =>
        base + "/" + packageSlug + "/" + entry.data.modulePath
      const mobilePackages = channels
        .get(version)!
        .map((data) => ({
          href: base + "/" + data.packageSlug,
          label: data.packageName.replace("@effect/", ""),
          selected: data.packageSlug === packageSlug,
        }))
        .sort((a, b) => a.label.localeCompare(b.label))
      return [
        key,
        { sections, mobilePackages, sorted, href, count: groups.length },
      ] as const
    }),
  )
  function navigation(version: string, slug: string, active?: ModuleEntry) {
    const { sections, sorted, mobilePackages, href, count } = models.get(
      version + "/" + slug,
    )!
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
    const versionLinks = docsVersionLinks(version, (target) => {
      const key = target + "/" + slug
      const suffix = active ? "/" + active.data.modulePath : ""
      const available = active ? ids.has(key + suffix) : packages.has(key)
      return apiRoot(target) + (available ? "/" + slug + suffix : "")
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
