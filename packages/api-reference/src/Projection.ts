import type * as TypeDoc from "typedoc"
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
