import * as Domain from "@website/domain/ApiReference"
import * as Crypto from "node:crypto"
import type * as TypeDoc from "typedoc"
import * as SourceLocation from "./SourceLocation.ts"

type Project = TypeDoc.JSONOutput.ProjectReflection
type Declaration = TypeDoc.JSONOutput.DeclarationReflection
type Reflection = TypeDoc.JSONOutput.SomeReflection

export const moduleReflectionOf = (project: Project) =>
  project.children?.find((child) => child.children !== undefined)

/** These declarations and signatures supply examples to the rendered module. */
export function declarationReflections(declaration: Declaration) {
  const reflections: Array<Reflection> = [declaration]
  if (declaration.signatures) {
    reflections.push(...declaration.signatures)
  }
  if (declaration.getSignature) {
    reflections.push(declaration.getSignature)
  }
  if (declaration.setSignature) {
    reflections.push(declaration.setSignature)
  }
  return reflections
}

function documentationOwners(module: Declaration | undefined) {
  const owners = new Set<Reflection>()
  if (module) {
    owners.add(module)
    for (const child of module.children ?? []) {
      for (const owner of declarationReflections(child)) {
        owners.add(owner)
      }
    }
  }
  return owners
}

// Offset IDs and their references together. Wrapping the offset distinguishes
// a negative relative ID from a TypeDoc sentinel such as -1.
function relativeId(id: number, projectId: number) {
  return id >= 0 ? [id - projectId] : id
}

function projection(project: Project) {
  const module = moduleReflectionOf(project)
  const owners = documentationOwners(module)
  return JSON.stringify(
    module ?? null,
    function (this: Reflection, key, value: unknown) {
      if ((key === "target" || key === "id") && typeof value === "number") {
        return relativeId(value, project.id)
      }
      if (typeof this.id !== "number") {
        return value
      }
      // TypeDoc's generated navigation data is independent of the rendered groups.
      switch (key) {
        case "groups":
        case "categories":
          return undefined
        case "comment":
          return owners.has(this) ? value : undefined
        case "sources":
          return value !== undefined && owners.has(this) && "sources" in this
            ? SourceLocation.firstSource(this.sources)
            : undefined
        default:
          return value
      }
    },
  )
}

/**
 * Identifies equivalent rendering inputs across revisions without changing raw
 * JSON. Bump FingerprintPrefix if a renderer change makes a previously ignored
 * field significant, or if the projection changes its representation.
 */
export function fingerprint(project: Project) {
  return (
    Domain.FingerprintPrefix +
    Crypto.createHash("sha256").update(projection(project)).digest("hex")
  )
}
