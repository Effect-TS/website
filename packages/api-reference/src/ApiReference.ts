import { moduleReflectionOf, declarationReflections } from "./Fingerprint.ts"
import { firstSource, type SourceLocation } from "./SourceLocation.ts"
import { findAndReplace } from "mdast-util-find-and-replace"
import rehypeStringify from "rehype-stringify"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import remarkRehype from "remark-rehype"
import type { JSONOutput } from "typedoc"
import { ReflectionKind } from "typedoc/models"
import { unified } from "unified"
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

export interface ApiReferenceOptions {
  moduleHref?: (modulePath: string) => string | undefined
  modulePath?: string
  resolveSymbolHref?: (
    target: Readonly<JSONOutput.ReflectionSymbolId>,
  ) => string | undefined
}

interface ApiReferenceRenderOptions extends ApiReferenceOptions {
  declarationAnchors: ReadonlySet<string>
  reflectionHrefs: ReadonlyMap<number, string>
}

export const ApiReference = {
  codeExamples,
  moduleView,
} as const

function moduleView(
  reflection: JSONOutput.ProjectReflection,
  options: ApiReferenceOptions = {},
): ApiModule {
  const moduleReflection = moduleReflectionOf(reflection)
  const children = moduleReflection?.children ?? []
  const childAnchorCounts = Map.groupBy(children, (child) =>
    declarationAnchor(child.name),
  )
  const declarationAnchors = new Set(
    children.map((child) => {
      const anchor = declarationAnchor(child.name)
      return (childAnchorCounts.get(anchor)?.length ?? 0) > 1
        ? `${anchor}-${reflectionKindName(child.kind)}`
        : anchor
    }),
  )
  const reflectionHrefs = reflectionHrefIndex(
    reflection,
    moduleReflection,
    children,
    childAnchorCounts,
    options,
  )
  const renderOptions: ApiReferenceRenderOptions = {
    ...options,
    declarationAnchors,
    reflectionHrefs,
  }
  const declarationCandidates = children.map((child) => {
    const comment = declarationComment(child)
    return {
      anchor: declarationAnchor(child.name),
      category: blockTagText(comment?.blockTags, "@category") ?? "Other",
      commentHtml: commentHtml(comment, renderOptions),
      commentMarkdown: commentMarkdown(comment, renderOptions),
      examples: declarationExamples(child),
      id: child.id,
      kind: child.kind,
      name: child.name,
      signature: Signature.declaration(child),
      since: blockTagText(comment?.blockTags, "@since"),
      ...firstSource(child.sources),
      stability: blockTagText(comment?.blockTags, "@stability"),
    }
  })
  const anchorCounts = Map.groupBy(
    declarationCandidates,
    (declaration) => declaration.anchor,
  )
  const declarations = declarationCandidates.map(
    ({ kind, ...declaration }) => ({
      ...declaration,
      anchor:
        (anchorCounts.get(declaration.anchor)?.length ?? 0) > 1
          ? `${declaration.anchor}-${reflectionKindName(kind)}`
          : declaration.anchor,
      kind: reflectionKindName(kind),
      typeKind: typeKindName(kind),
    }),
  )
  const groups = Map.groupBy(
    declarations,
    (declaration) => declaration.category,
  )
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
      name: titleCase(name),
      slug: `category-${declarationAnchor(name.toLowerCase())}`,
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name))
  const source = declarations.find(
    (d) => d.location !== undefined || d.sourceUrl !== undefined,
  )
  const versions = declarations.flatMap((declaration) =>
    declaration.since === undefined ? [] : [declaration.since],
  )

  return {
    commentHtml: commentHtml(moduleReflection?.comment, renderOptions),
    commentMarkdown: commentMarkdown(moduleReflection?.comment, renderOptions),
    declarationCount: declarations.length,
    examples:
      moduleReflection === undefined
        ? []
        : retargetExamples(
            reflectionExamples(moduleReflection),
            moduleReflection,
          ),
    groups: sortedGroups,
    since: versions.toSorted(compareVersions)[0],
    sourceUrl: source?.sourceUrl,
    location: source?.location,
    stability: blockTagText(moduleReflection?.comment?.blockTags, "@stability"),
  }
}

function reflectionHrefIndex(
  reflection: JSONOutput.ProjectReflection,
  moduleReflection: JSONOutput.DeclarationReflection | undefined,
  declarations: ReadonlyArray<JSONOutput.DeclarationReflection>,
  anchorCounts: ReadonlyMap<
    string,
    ReadonlyArray<JSONOutput.DeclarationReflection>
  >,
  options: ApiReferenceOptions,
): ReadonlyMap<number, string> {
  const hrefs = new Map<number, string>()
  const moduleHref =
    options.modulePath === undefined
      ? undefined
      : options.moduleHref?.(options.modulePath)
  if (moduleHref === undefined) return hrefs

  hrefs.set(reflection.id, moduleHref)
  if (moduleReflection !== undefined) hrefs.set(moduleReflection.id, moduleHref)
  for (const declaration of declarations) {
    const baseAnchor = declarationAnchor(declaration.name)
    const anchor =
      (anchorCounts.get(baseAnchor)?.length ?? 0) > 1
        ? `${baseAnchor}-${reflectionKindName(declaration.kind)}`
        : baseAnchor
    indexReflectionHref(declaration, `${moduleHref}#${anchor}`, hrefs)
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

function declarationComment(
  declaration: JSONOutput.DeclarationReflection,
): JSONOutput.Comment | undefined {
  return (
    declaration.comment ??
    declaration.signatures?.find((signature) => signature.comment !== undefined)
      ?.comment
  )
}

function declarationAnchor(name: string): string {
  const anchor = name.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "")
  return anchor.length > 0 ? anchor : "declaration"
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
    if (difference !== 0) return difference
  }
  return 0
}

function commentHtml(
  value: JSONOutput.Comment | undefined,
  options: ApiReferenceRenderOptions,
): string | undefined {
  if (value === undefined) return undefined
  const markdown = commentMarkdown(value, options, false)
  const blocks =
    markdown === undefined ? [] : [renderMarkdown(markdown, options)]
  const see = seeMarkdown(value, options)
  if (see !== undefined) {
    blocks.push("<h4>See</h4>", renderMarkdown(see, options))
  }
  return blocks.length > 0 ? blocks.join("") : undefined
}

function renderMarkdown(
  markdown: string,
  options: ApiReferenceRenderOptions,
): string {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkModuleReferences, options)
    .use(remarkRehype)
    .use(rehypeStringify)
    .processSync(removeEmptyTableRows(markdown))
    .toString()
    .trim()
    .replaceAll("<table>", '<div class="api-table"><table>')
    .replaceAll("</table>", "</table></div>")
}

function remarkModuleReferences(options: ApiReferenceRenderOptions) {
  return (tree: Parameters<typeof findAndReplace>[0]) => {
    findAndReplace(
      tree,
      [
        /\bmodule:[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9_$-]+)?/g,
        (value: string) => {
          const reference = parseModuleReference(value)
          if (reference === undefined) return false
          const name =
            reference.declaration ?? reference.modulePath.split("/").at(-1)
          const label = name === undefined ? reference.modulePath : name
          const href = options.moduleHref?.(reference.modulePath)
          if (href === undefined) return { type: "inlineCode", value: label }
          if (
            reference.declaration !== undefined &&
            options.modulePath !== undefined &&
            reference.modulePath === options.modulePath
          ) {
            const anchor = declarationAnchor(reference.declaration)
            if (!options.declarationAnchors.has(anchor)) {
              return { type: "inlineCode", value: label }
            }
            return {
              type: "link",
              url: `${href}#${anchor}`,
              children: [{ type: "inlineCode", value: label }],
            }
          }
          return {
            type: "link",
            url:
              reference.declaration === undefined ||
              options.modulePath !== undefined
                ? href
                : `${href}#${declarationAnchor(reference.declaration)}`,
            children: [{ type: "inlineCode", value: label }],
          }
        },
      ],
      { ignore: ["link", "linkReference"] },
    )
  }
}

function removeEmptyTableRows(markdown: string): string {
  return markdown
    .split("\n")
    .filter((line) => !/^\s*\|(?:\s*\|)+\s*$/.test(line))
    .join("\n")
}

function commentMarkdown(
  value: JSONOutput.Comment | undefined,
  options: ApiReferenceRenderOptions,
  includeSee = true,
): string | undefined {
  if (value === undefined) return undefined
  const blocks = [commentPartsMarkdown(value.summary, options).trim()]
  const see = includeSee ? seeMarkdown(value, options) : undefined
  if (see !== undefined) blocks.push("#### See", see)
  const markdown = blocks.filter(Boolean).join("\n\n")
  return markdown.length > 0 ? markdown : undefined
}

function seeMarkdown(
  value: JSONOutput.Comment,
  options: ApiReferenceRenderOptions,
): string | undefined {
  const items = value.blockTags
    ?.filter((tag) => tag.tag === "@see")
    .map((tag) => commentPartsMarkdown(tag.content, options).trim())
    .filter(Boolean)
  return items === undefined || items.length === 0
    ? undefined
    : items.map((item) => (/^-\s/.test(item) ? item : `- ${item}`)).join("\n")
}

function commentPartsMarkdown(
  parts: ReadonlyArray<JSONOutput.CommentDisplayPart>,
  options: ApiReferenceRenderOptions,
): string {
  let markdown = ""
  for (const part of parts) {
    if (part.kind === "code" && parseFencedCode(part.text) !== undefined) {
      markdown = markdown.replace(
        /(?:^|\n\n)\*\*Example\*\*(?:\s*\([^)]+\))?\s*$/,
        "",
      )
      continue
    }
    markdown +=
      part.kind === "inline-tag" ? inlineTagMarkdown(part, options) : part.text
  }
  return markdown
}

function inlineTagMarkdown(
  part: JSONOutput.InlineTagDisplayPart,
  options: ApiReferenceRenderOptions,
): string {
  const label = part.tsLinkText ?? part.text
  if (parseModuleReference(label) !== undefined) return label
  if (
    part.tag !== "@link" &&
    part.tag !== "@linkcode" &&
    part.tag !== "@linkplain"
  ) {
    return part.text
  }

  const codeLabel = markdownCodeLabel(label)
  const renderedLabel =
    part.tag === "@linkcode" || codeLabel !== undefined
      ? inlineCode(codeLabel ?? label)
      : escapeMarkdownText(label)
  const href = inlineTagHref(part.target, options)
  return href === undefined
    ? renderedLabel
    : `[${renderedLabel}](<${href.replaceAll(">", "%3E")}>)`
}

function markdownCodeLabel(value: string): string | undefined {
  const delimiter = /^`+/.exec(value)?.[0]
  const closingDelimiter = /`+$/.exec(value)?.[0]
  if (
    delimiter === undefined ||
    closingDelimiter !== delimiter ||
    value.length < delimiter.length * 2
  ) {
    return undefined
  }
  let label = value.slice(delimiter.length, -delimiter.length)
  if (label.startsWith(" ") && label.endsWith(" ") && /\S/.test(label)) {
    label = label.slice(1, -1)
  }
  return label
}

function inlineTagHref(
  target: JSONOutput.InlineTagDisplayPart["target"],
  options: ApiReferenceRenderOptions,
): string | undefined {
  if (target === undefined) return undefined
  if (typeof target === "number") return options.reflectionHrefs.get(target)
  if (typeof target === "string") return safeLinkHref(target)
  return options.resolveSymbolHref?.(target)
}

function safeLinkHref(value: string): string | undefined {
  if (
    value.includes("\\") ||
    Array.from(value).some((character) => character.charCodeAt(0) <= 32)
  ) {
    return undefined
  }
  if (
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("#")
  ) {
    return value.startsWith("//") ? undefined : value
  }
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
      ? value
      : undefined
  } catch {
    return undefined
  }
}

function escapeMarkdownText(value: string): string {
  return value.replace(/[\\`*{}[\]()#+\-.!_|<>]/g, "\\$&")
}

function inlineCode(value: string): string {
  const longestRun = Math.max(
    0,
    ...Array.from(value.matchAll(/`+/g), (match) => match[0].length),
  )
  const delimiter = "`".repeat(longestRun + 1)
  const padding = /^\s|\s$|^`|`$/.test(value) ? " " : ""
  return `${delimiter}${padding}${value}${padding}${delimiter}`
}

function parseModuleReference(value: string):
  | {
      modulePath: string
      declaration: string | undefined
    }
  | undefined {
  const match = /^module:([^\s|]+)$/.exec(value.trim())
  const target = match?.[1]
  if (target === undefined) return undefined
  const separator = target.indexOf(".")
  return separator === -1
    ? { modulePath: target, declaration: undefined }
    : {
        modulePath: target.slice(0, separator),
        declaration: target.slice(separator + 1),
      }
}

function codeExamples(
  reflection: JSONOutput.ProjectReflection,
): ReadonlyArray<ApiCodeExample> {
  const examples: Array<ApiCodeExample> = []
  visitReflection(reflection, examples)
  return examples
}

function declarationExamples(
  declaration: JSONOutput.DeclarationReflection,
): ReadonlyArray<ApiCodeExample> {
  const reflections = declarationReflections(declaration)
  const examples = retargetExamples(
    reflections.flatMap(reflectionExamples),
    declaration,
  )
  const unique = new Map<string, ApiCodeExample>()
  for (const example of examples) {
    const key = JSON.stringify([
      example.language,
      example.source,
      example.title,
    ])
    if (!unique.has(key)) unique.set(key, example)
  }
  return [...unique.values()]
}

function retargetExamples(
  examples: ReadonlyArray<ApiCodeExample>,
  owner: JSONOutput.DeclarationReflection,
): ReadonlyArray<ApiCodeExample> {
  const ownerSince = blockTagText(owner.comment?.blockTags, "@since")
  const ownerSource = firstSource(owner.sources)
  return examples.map((example) => ({
    ...example,
    ownerId: owner.id,
    ownerName: owner.name,
    since: example.since ?? ownerSince,
    ...(example.sourceUrl || example.location ? {} : ownerSource),
  }))
}

function visitReflection(
  reflection: JSONOutput.SomeReflection,
  examples: Array<ApiCodeExample>,
): void {
  examples.push(...reflectionExamples(reflection))
  for (const child of reflectionChildren(reflection)) {
    visitReflection(child, examples)
  }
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

function reflectionExamples(
  reflection: JSONOutput.SomeReflection,
): ReadonlyArray<ApiCodeExample> {
  const comment = reflection.comment
  if (comment === undefined) {
    return []
  }

  const since = blockTagText(comment.blockTags, "@since")
  const origin = firstSource(
    "sources" in reflection ? reflection.sources : undefined,
  )
  const parts = comment.summary
  const examples: Array<ApiCodeExample> = []

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (part === undefined || part.kind !== "code") {
      continue
    }
    const fencedCode = parseFencedCode(part.text)
    if (fencedCode === undefined) {
      continue
    }

    examples.push({
      ...fencedCode,
      ownerId: reflection.id,
      ownerName: reflection.name,
      since,
      ...origin,
      title: exampleTitle(parts.slice(0, index)),
    })
  }

  if (comment.blockTags !== undefined) {
    for (const tag of comment.blockTags) {
      if (tag.tag !== "@example") {
        continue
      }
      for (const part of tag.content) {
        if (part.kind !== "code") {
          continue
        }
        const fencedCode = parseFencedCode(part.text)
        if (fencedCode !== undefined) {
          examples.push({
            ...fencedCode,
            ownerId: reflection.id,
            ownerName: reflection.name,
            since,
            ...origin,
            title: tag.name,
          })
        }
      }
    }
  }

  return examples
}

function parseFencedCode(
  value: string,
): Pick<ApiCodeExample, "language" | "source"> | undefined {
  const match = /^```([^\n]*)\n([\s\S]*?)\n```\s*$/.exec(value)
  if (match === null) {
    return undefined
  }

  const info = (match[1] ?? "").trim()
  const language = normalizeLanguage(info.split(/\s+/, 1)[0] ?? "")
  const source = match[2]
  return language === undefined || source === undefined
    ? undefined
    : { language, source }
}

function normalizeLanguage(
  value: string,
): ApiCodeExample["language"] | undefined {
  switch (value) {
    case "bash":
    case "sh":
    case "shell":
      return "bash"
    case "json":
      return value
    case "js":
    case "jsx":
    case "javascript":
      return "javascript"
    case "":
    case "ts":
    case "tsx":
    case "typescript":
      return "typescript"
    default:
      return undefined
  }
}

function exampleTitle(
  parts: ReadonlyArray<JSONOutput.CommentDisplayPart>,
): string | undefined {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]
    if (part === undefined || part.kind !== "text") {
      continue
    }
    const match = /\*\*Example\*\*(?:\s*\(([^)]+)\))?[^]*$/.exec(part.text)
    if (match !== null) {
      return match[1]
    }
  }
  return undefined
}

function blockTagText(
  value: ReadonlyArray<JSONOutput.CommentTag> | undefined,
  tagName: string,
): string | undefined {
  const tag = value?.find((candidate) => candidate.tag === tagName)
  if (tag === undefined) {
    return undefined
  }
  const text = tag.content
    .map((part) => part.text)
    .join("")
    .trim()
  return text.length > 0 ? text : undefined
}
