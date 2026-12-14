import { findAndReplace } from "mdast-util-find-and-replace"
import rehypeStringify from "rehype-stringify"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import remarkRehype from "remark-rehype"
import type { JSONOutput } from "typedoc"

import { unified } from "unified"
import * as Projection from "./Projection.ts"
import { firstSource } from "./SourceLocation.ts"
import type { ApiCodeExample } from "./ApiReference.ts"
export interface ApiReferenceOptions {
  moduleHref?: (modulePath: string) => string | undefined
  modulePath?: string | undefined
  resolveSymbolHref?: (
    target: Readonly<JSONOutput.ReflectionSymbolId>,
  ) => string | undefined
}

export interface RenderOptions extends ApiReferenceOptions {
  declarationAnchors: ReadonlySet<string>
  reflectionHrefs: ReadonlyMap<number, string>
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

export function declarationAnchor(name: string): string {
  const anchor = name.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "")
  return anchor.length > 0 ? anchor : "declaration"
}

/** Each processor closes over a single module's link index. */
export function make(options: RenderOptions) {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkModuleReferences, options)
    .use(remarkRehype)
    .use(rehypeStringify)
  const html = (markdown: string) =>
    processor
      .processSync(removeEmptyTableRows(markdown))
      .toString()
      .trim()
      .replaceAll("<table>", '<div class="api-table"><table>')
      .replaceAll("</table>", "</table></div>")
  function render(comment: JSONOutput.Comment | undefined) {
    const summary = comment
      ? commentPartsMarkdown(comment.summary, options).trim()
      : ""
    const see = comment ? seeMarkdown(comment, options) : undefined
    const markdown = see
      ? [summary, "#### See", see].filter(Boolean).join("\n\n")
      : summary
    const body = summary ? html(summary) : ""
    const rendered = see ? body + "<h4>See</h4>" + html(see) : body
    return {
      commentHtml: rendered || undefined,
      commentMarkdown: markdown || undefined,
    }
  }
  return {
    declaration(child: JSONOutput.DeclarationReflection) {
      const comment = declarationComment(child)
      return {
        ...render(comment),
        category: blockTagText(comment?.blockTags, "@category") ?? "Other",
        examples: declarationExamples(child),
        since: blockTagText(comment?.blockTags, "@since"),
        stability: blockTagText(comment?.blockTags, "@stability"),
        ...firstSource(child.sources),
      }
    },
    module(owner: JSONOutput.DeclarationReflection | undefined) {
      return {
        ...render(owner?.comment),
        examples: owner
          ? retargetExamples(reflectionExamples(owner), owner)
          : [],
        stability: blockTagText(owner?.comment?.blockTags, "@stability"),
      }
    },
  }
}

function remarkModuleReferences(options: RenderOptions) {
  return (tree: Parameters<typeof findAndReplace>[0]) => {
    findAndReplace(
      tree,
      [
        /\bmodule:[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9_$-]+)?/g,
        (value: string) => {
          const reference = parseModuleReference(value)
          if (reference === undefined) {
            return false
          }
          const name =
            reference.declaration ?? reference.modulePath.split("/").at(-1)
          const label = name === undefined ? reference.modulePath : name
          const href = options.moduleHref?.(reference.modulePath)
          if (href === undefined) {
            return { type: "inlineCode", value: label }
          }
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

function seeMarkdown(
  value: JSONOutput.Comment,
  options: RenderOptions,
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
  options: RenderOptions,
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
  options: RenderOptions,
): string {
  const label = part.tsLinkText ?? part.text
  if (parseModuleReference(label) !== undefined) {
    return label
  }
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
  options: RenderOptions,
): string | undefined {
  if (target === undefined) {
    return undefined
  }
  if (typeof target === "number") {
    return options.reflectionHrefs.get(target)
  }
  if (typeof target === "string") {
    return safeLinkHref(target)
  }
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
  if (target === undefined) {
    return undefined
  }
  const separator = target.indexOf(".")
  return separator === -1
    ? { modulePath: target, declaration: undefined }
    : {
        modulePath: target.slice(0, separator),
        declaration: target.slice(separator + 1),
      }
}

function declarationExamples(
  declaration: JSONOutput.DeclarationReflection,
): ReadonlyArray<ApiCodeExample> {
  const reflections = Projection.declarationReflections(declaration)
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
