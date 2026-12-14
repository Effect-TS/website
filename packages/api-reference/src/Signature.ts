import type { JSONOutput } from "typedoc"
import { ReflectionKind } from "typedoc/models"
import { CodeSnippet } from "./CodeSnippet.ts"

export function declaration(
  declaration: JSONOutput.DeclarationReflection,
): string | undefined {
  const typeParameters = formatTypeParameters(declaration.typeParameters)

  switch (declaration.kind) {
    case ReflectionKind.Function:
      return declaration.signatures
        ?.map(
          (signature) =>
            `declare function ${declaration.name}${formatDeclarationSignature(signature)}`,
        )
        .join("\n")
    case ReflectionKind.Variable:
      return declaration.type === undefined
        ? undefined
        : `declare const ${declaration.name}: ${formatType(declaration.type)}`
    case ReflectionKind.Interface: {
      const extended = formatHeritageClause(
        "extends",
        declaration.extendedTypes,
      )
      return `interface ${declaration.name}${typeParameters}${extended} ${formatObjectBody(declaration)}`
    }
    case ReflectionKind.Class: {
      const extended = formatHeritageClause(
        "extends",
        declaration.extendedTypes,
      )
      const implemented = formatHeritageClause(
        "implements",
        declaration.implementedTypes,
      )
      return `declare class ${declaration.name}${typeParameters}${extended}${implemented} ${formatObjectBody(declaration)}`
    }
    case ReflectionKind.TypeAlias:
      if (declaration.type !== undefined) {
        return `type ${declaration.name}${typeParameters} = ${formatType(declaration.type)}`
      }
      return `type ${declaration.name}${typeParameters} = ${formatObjectBody(declaration)}`
    default:
      return undefined
  }
}

function formatDeclarationSignature(
  signature: JSONOutput.SignatureReflection,
): string {
  return `${formatSignatureHead(signature)}: ${formatType(signature.type)}`
}

function formatFunctionType(signature: JSONOutput.SignatureReflection): string {
  return `${formatSignatureHead(signature)} => ${formatType(signature.type)}`
}

function formatSignatureHead(
  signature: JSONOutput.SignatureReflection,
): string {
  const parameters = signature.parameters ?? []
  const args = parameters.map(formatParameter).join(", ")
  return `${formatTypeParameters(signature.typeParameters)}(${args})`
}

function formatParameter(parameter: JSONOutput.ParameterReflection): string {
  const rest = parameter.flags.isRest === true ? "..." : ""
  const optional =
    parameter.flags.isOptional === true && rest.length === 0 ? "?" : ""
  return `${rest}${parameter.name}${optional}: ${formatType(parameter.type)}`
}

function formatTypeParameters(
  parameters: ReadonlyArray<JSONOutput.TypeParameterReflection> | undefined,
): string {
  return parameters === undefined || parameters.length === 0
    ? ""
    : `<${parameters.map(formatTypeParameter).join(", ")}>`
}

function formatTypeParameter(
  parameter: JSONOutput.TypeParameterReflection,
): string {
  const variance =
    parameter.varianceModifier === undefined
      ? ""
      : `${parameter.varianceModifier} `
  const constraint =
    parameter.type === undefined ? "" : ` extends ${formatType(parameter.type)}`
  const defaultType =
    parameter.default === undefined ? "" : ` = ${formatType(parameter.default)}`
  return `${variance}${parameter.name}${constraint}${defaultType}`
}

function formatHeritageClause(
  keyword: "extends" | "implements",
  types: ReadonlyArray<JSONOutput.SomeType> | undefined,
): string {
  return types === undefined || types.length === 0
    ? ""
    : ` ${keyword} ${types.map((type) => formatType(type)).join(", ")}`
}

function formatObjectBody(
  declaration: JSONOutput.DeclarationReflection,
  depth = 0,
): string {
  const members = [
    ...(declaration.signatures ?? []).map(
      (signature) => `${formatDeclarationSignature(signature)};`,
    ),
    ...(declaration.indexSignatures ?? []).map(formatIndexSignature),
    ...(declaration.children ?? [])
      .filter((child) => child.flags.isInherited !== true)
      .flatMap(formatMember),
  ]
  if (members.length === 0 || depth > 12) {
    return "{}"
  }
  return `{\n${members.map((member) => indent(member)).join("\n")}\n}`
}

function formatIndexSignature(
  signature: JSONOutput.SignatureReflection,
): string {
  const parameters = signature.parameters ?? []
  return `[${parameters.map(formatParameter).join(", ")}]: ${formatType(signature.type)};`
}

function formatMember(
  member: JSONOutput.DeclarationReflection,
): ReadonlyArray<string> {
  const name = CodeSnippet.typescriptPropertyName(member.name)
  const optional = member.flags.isOptional === true ? "?" : ""
  const readonly = member.flags.isReadonly === true ? "readonly " : ""
  const staticModifier = member.flags.isStatic === true ? "static " : ""
  const abstract = member.flags.isAbstract === true ? "abstract " : ""
  const modifiers = `${abstract}${staticModifier}`

  switch (member.kind) {
    case ReflectionKind.Constructor:
      return (member.signatures ?? []).map(
        (signature) => `constructor${formatSignatureHead(signature)};`,
      )
    case ReflectionKind.Method:
      return (member.signatures ?? []).map(
        (signature) =>
          `${modifiers}${name}${optional}${formatDeclarationSignature(signature)};`,
      )
    case ReflectionKind.Accessor: {
      const type =
        member.getSignature?.type ?? member.setSignature?.parameters?.[0]?.type
      return [`${modifiers}${readonly}${name}${optional}: ${formatType(type)};`]
    }
    default:
      if (member.type !== undefined) {
        return [
          `${modifiers}${readonly}${name}${optional}: ${formatType(member.type)};`,
        ]
      }
      return []
  }
}

function indent(value: string): string {
  return value
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")
}

// A member needs parentheses when it binds more loosely than its parent.
const precedence = {
  conditional: 1,
  union: 2,
  intersection: 3,
  operator: 4,
  indexed: 5,
}

function formatType(
  value: JSONOutput.SomeType | undefined,
  depth = 0,
  parent = 0,
): string {
  const wrap = (text: string, level: number) =>
    level < parent ? `(${text})` : text
  if (value === undefined || depth > 12) {
    return "unknown"
  }
  switch (value.type) {
    case "intrinsic":
    case "unknown":
      return value.name
    case "reference": {
      const args = value.typeArguments ?? []
      return args.length === 0
        ? value.name
        : `${value.name}<${args.map((argument) => formatType(argument, depth + 1)).join(", ")}>`
    }
    case "union":
    case "intersection": {
      const level = precedence[value.type]
      const members = value.types.map((member) =>
        formatType(member, depth + 1, level),
      )
      return wrap(members.join(value.type === "union" ? " | " : " & "), level)
    }
    case "array":
      return `Array<${formatType(value.elementType, depth + 1)}>`
    case "tuple":
      return `[${(value.elements ?? []).map((element) => formatType(element, depth + 1)).join(", ")}]`
    case "namedTupleMember":
      return `${value.name}${value.isOptional ? "?" : ""}: ${formatType(value.element, depth + 1)}`
    case "literal":
      return JSON.stringify(value.value) ?? "undefined"
    case "typeOperator":
      return wrap(
        `${value.operator} ${formatType(value.target, depth + 1, precedence.operator)}`,
        precedence.operator,
      )
    case "indexedAccess":
      return `${formatType(value.objectType, depth + 1, precedence.indexed)}[${formatType(value.indexType, depth + 1)}]`
    case "query":
      return `typeof ${formatType(value.queryType, depth + 1)}`
    case "reflection": {
      const signatures = value.declaration.signatures ?? []
      const children = value.declaration.children ?? []
      const indexSignatures = value.declaration.indexSignatures ?? []
      if (
        signatures.length === 1 &&
        children.length === 0 &&
        indexSignatures.length === 0
      ) {
        const signature = signatures[0]
        return signature === undefined
          ? "unknown"
          : wrap(formatFunctionType(signature), precedence.conditional)
      }
      return formatObjectBody(value.declaration, depth + 1)
    }
    case "optional":
      return `${formatType(value.elementType, depth + 1, precedence.indexed)}?`
    case "rest":
      return `...${formatType(value.elementType, depth + 1)}`
    case "conditional":
      return wrap(
        `${formatType(value.checkType, depth + 1, precedence.union)} extends ${formatType(value.extendsType, depth + 1, precedence.union)} ? ${formatType(value.trueType, depth + 1)} : ${formatType(value.falseType, depth + 1)}`,
        precedence.conditional,
      )
    case "inferred":
      return `infer ${value.name}${value.constraint === undefined ? "" : ` extends ${formatType(value.constraint, depth + 1)}`}`
    case "predicate":
      return `${value.asserts ? "asserts " : ""}${value.name}${value.targetType === undefined ? "" : ` is ${formatType(value.targetType, depth + 1)}`}`
    case "templateLiteral":
      return `\`${value.head}${value.tail.map(([type, text]) => `\${${formatType(type, depth + 1)}}${text}`).join("")}\``
    case "mapped": {
      const readonly =
        value.readonlyModifier === "-"
          ? "-readonly "
          : value.readonlyModifier === "+"
            ? "readonly "
            : ""
      const optional =
        value.optionalModifier === "-"
          ? "-?"
          : value.optionalModifier === "+"
            ? "?"
            : ""
      const remap = value.nameType
        ? ` as ${formatType(value.nameType, depth + 1)}`
        : ""
      return `{ ${readonly}[${value.parameter} in ${formatType(value.parameterType, depth + 1)}${remap}]${optional}: ${formatType(value.templateType, depth + 1)} }`
    }
  }
}
