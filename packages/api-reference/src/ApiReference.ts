import * as Projection from "./Projection.ts"
import * as Documentation from "./Documentation.ts"
import type { SourceLocation } from "./SourceLocation.ts"
import type { JSONOutput } from "typedoc"
import { ReflectionKind } from "typedoc/models"
import * as Signature from "./Signature.ts"
import type { CodeSnippetLanguage } from "./CodeSnippet.ts"

export interface ApiCodeExample {
  language: CodeSnippetLanguage
  ownerId: number
  ownerName: string
  since: string | undefined
  source: string
  location?: SourceLocation | undefined
  sourceUrl: string | undefined
  title: string | undefined
}

export interface ApiDeclaration {
  anchor: string
  category: string
  commentHtml: string | undefined
  commentMarkdown: string | undefined
  examples: ReadonlyArray<ApiCodeExample>
  id: number
  kind: string
  name: string
  signature: string | undefined
  since: string | undefined
  location?: SourceLocation | undefined
  sourceUrl: string | undefined
  stability: string | undefined
  typeKind: string | undefined
}

export interface ApiDeclarationGroup {
  declarations: ReadonlyArray<ApiDeclaration>
  name: string
  slug: string
}

export interface ApiModule {
  commentHtml: string | undefined
  commentMarkdown: string | undefined
  declarationCount: number
  examples: ReadonlyArray<ApiCodeExample>
  groups: ReadonlyArray<ApiDeclarationGroup>
  since: string | undefined
  location?: SourceLocation | undefined
  sourceUrl: string | undefined
  stability: string | undefined
}

export const ApiReference = {
  moduleView,
} as const

function moduleView(
  reflection: JSONOutput.ProjectReflection,
  options: Documentation.ApiReferenceOptions = {},
): ApiModule {
  const moduleReflection = Projection.moduleReflectionOf(reflection)
  const children = moduleReflection?.children ?? []
  const declarationAnchors = new Set<string>()
  const plan = planDeclarations(children, declarationAnchors)
  const reflectionHrefs = reflectionHrefIndex(
    reflection,
    moduleReflection,
    plan,
    options,
  )
  const render = Documentation.make({
    ...options,
    declarationAnchors,
    reflectionHrefs,
  })
  const declarations = plan.map(({ child, anchor, kind }) => {
    return {
      ...render.declaration(child),
      anchor,
      id: child.id,
      kind,
      typeKind: typeKindName(child.kind),
      name: child.name,
      signature: Signature.declaration(child),
    }
  })
  const groups = Map.groupBy(declarations, (declaration) =>
    declaration.category.trim().toLowerCase(),
  )
  const ids = new Set(declarationAnchors)
  const sortedGroups = [...groups]
    .map(([name, groupedDeclarations]) => ({
      declarations: groupedDeclarations.toSorted(
        (left, right) =>
          left.name.localeCompare(right.name) ||
          Number(left.typeKind !== undefined) -
            Number(right.typeKind !== undefined) ||
          (left.typeKind ?? "").localeCompare(right.typeKind ?? "") ||
          left.id - right.id,
      ),
      name: titleCase(
        groupedDeclarations.find((d) => /[A-Z]{2}/.test(d.category))
          ?.category ??
          groupedDeclarations[0]?.category ??
          name,
      ),
      slug: uniqueId(`category-${Documentation.declarationAnchor(name)}`, ids),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name))
  const source = declarations.find(
    (d) => d.location !== undefined || d.sourceUrl !== undefined,
  )
  const versions = declarations.flatMap((declaration) =>
    declaration.since === undefined ? [] : [declaration.since],
  )

  return {
    ...render.module(moduleReflection),
    declarationCount: declarations.length,
    groups: sortedGroups,
    since: versions.toSorted(compareVersions)[0],
    sourceUrl: source?.sourceUrl,
    location: source?.location,
  }
}

function uniqueId(base: string, used: Set<string>) {
  let id = base
  for (let suffix = 2; used.has(id); suffix++) {
    id = `${base}-${suffix}`
  }
  used.add(id)
  return id
}

function planDeclarations(
  children: ReadonlyArray<JSONOutput.DeclarationReflection>,
  used: Set<string>,
) {
  const plan = children.map((child) => ({
    child,
    anchor: Documentation.declarationAnchor(child.name),
    kind: reflectionKindName(child.kind),
  }))
  const groups = Map.groupBy(plan, (item) => item.anchor)
  for (const [base, group] of groups) {
    if (group.length === 1) {
      used.add(base)
    }
  }
  for (const item of plan) {
    if ((groups.get(item.anchor)?.length ?? 0) > 1) {
      item.anchor = uniqueId(`${item.anchor}-${item.kind}`, used)
    }
  }
  return plan
}

function reflectionHrefIndex(
  reflection: JSONOutput.ProjectReflection,
  moduleReflection: JSONOutput.DeclarationReflection | undefined,
  plan: ReturnType<typeof planDeclarations>,
  options: Documentation.ApiReferenceOptions,
): ReadonlyMap<number, string> {
  const hrefs = new Map<number, string>()
  const moduleHref =
    options.modulePath === undefined
      ? undefined
      : options.moduleHref?.(options.modulePath)
  if (moduleHref === undefined) {
    return hrefs
  }

  hrefs.set(reflection.id, moduleHref)
  if (moduleReflection !== undefined) {
    hrefs.set(moduleReflection.id, moduleHref)
  }
  for (const { child, anchor } of plan) {
    indexReflectionHref(child, `${moduleHref}#${anchor}`, hrefs)
  }
  return hrefs
}

function indexReflectionHref(
  reflection: JSONOutput.SomeReflection,
  href: string,
  hrefs: Map<number, string>,
): void {
  hrefs.set(reflection.id, href)
  for (const child of reflectionChildren(reflection)) {
    indexReflectionHref(child, href, hrefs)
  }
}

function titleCase(value: string): string {
  return value.replace(/\b\w/g, (character) => character.toUpperCase())
}

function reflectionKindName(kind: number): string {
  switch (kind) {
    case ReflectionKind.Namespace:
      return "namespace"
    case ReflectionKind.Variable:
      return "variable"
    case ReflectionKind.Function:
      return "function"
    case ReflectionKind.Class:
      return "class"
    case ReflectionKind.Interface:
      return "interface"
    case ReflectionKind.TypeAlias:
      return "type"
    default:
      return `kind-${kind}`
  }
}

function typeKindName(kind: number): string | undefined {
  switch (kind) {
    case ReflectionKind.Interface:
      return "interface"
    case ReflectionKind.TypeAlias:
      return "type"
    default:
      return undefined
  }
}

function compareVersions(left: string, right: string): number {
  const leftParts = left.split(".").map(Number)
  const rightParts = right.split(".").map(Number)
  for (
    let index = 0;
    index < Math.max(leftParts.length, rightParts.length);
    index += 1
  ) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
    if (difference !== 0) {
      return difference
    }
  }
  return 0
}

function reflectionChildren(
  reflection: JSONOutput.SomeReflection,
): ReadonlyArray<JSONOutput.SomeReflection> {
  const children: Array<JSONOutput.SomeReflection> = []
  if ("children" in reflection && reflection.children !== undefined) {
    children.push(...reflection.children)
  }
  if ("signatures" in reflection && reflection.signatures !== undefined) {
    children.push(...reflection.signatures)
  }
  if (
    "indexSignatures" in reflection &&
    reflection.indexSignatures !== undefined
  ) {
    children.push(...reflection.indexSignatures)
  }
  if ("parameters" in reflection && reflection.parameters !== undefined) {
    children.push(...reflection.parameters)
  }
  if (
    "typeParameters" in reflection &&
    reflection.typeParameters !== undefined
  ) {
    children.push(...reflection.typeParameters)
  }
  if ("getSignature" in reflection && reflection.getSignature !== undefined) {
    children.push(reflection.getSignature)
  }
  if ("setSignature" in reflection && reflection.setSignature !== undefined) {
    children.push(reflection.setSignature)
  }
  return children
}
