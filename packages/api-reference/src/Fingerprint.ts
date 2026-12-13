import { FingerprintPrefix } from "@website/domain/ApiReference"
import { createHash } from "node:crypto"
import type { JSONOutput } from "typedoc"
import { firstSource } from "./SourceLocation.ts"

export const moduleReflectionOf = (project: JSONOutput.ProjectReflection) =>
  project.children?.find((child) => child.children !== undefined)

export function declarationReflections(
  declaration: JSONOutput.DeclarationReflection,
) {
  const reflections: Array<JSONOutput.SomeReflection> = [declaration]
  if (declaration.signatures) reflections.push(...declaration.signatures)
  if (declaration.getSignature) reflections.push(declaration.getSignature)
  if (declaration.setSignature) reflections.push(declaration.setSignature)
  return reflections
}

// Version the projection independently of the raw TypeDoc and document formats.
// Only moduleView's documentation owners contribute comments and locations.
export function fingerprint(project: JSONOutput.ProjectReflection) {
  const module = moduleReflectionOf(project)
  const owners = new Set<JSONOutput.SomeReflection>(module ? [module] : [])
  for (const child of module?.children ?? []) {
    for (const owner of declarationReflections(child)) owners.add(owner)
  }

  const input = JSON.stringify(
    module ?? null,
    function (this: JSONOutput.SomeReflection, key, value: unknown) {
      // Preserve order, equality and numeric link targets across TypeDoc id shifts.
      // Keep negative sentinel targets distinct from relative ids.
      if (
        (key === "target" || key === "id") &&
        typeof value === "number" &&
        value >= 0
      )
        return [value - project.id]
      if (typeof this.id === "number") {
        if (key === "groups" || key === "categories") return undefined
        if (key === "comment" && !owners.has(this)) return undefined
        if (key === "sources" && value !== undefined)
          return owners.has(this) && "sources" in this
            ? firstSource(this.sources)
            : undefined
      }
      return value
    },
  )
  return FingerprintPrefix + createHash("sha256").update(input).digest("hex")
}
