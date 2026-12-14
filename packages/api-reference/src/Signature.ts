import type { JSONOutput } from "typedoc"
import { ReflectionKind } from "typedoc/models"

// Reserved words may be exported, but cannot be local binding names.
const reserved = new Set(
  `await break case catch class const continue debugger default delete do else enum
  export extends false finally for function if implements import in instanceof
  interface let new null package private protected public return static super switch
  this throw true try typeof var void while with yield`.split(/\s+/),
)

const identifier = /^[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*$/u
const computedProperty = /^\[[^\]\r\n]+\]$/

function typescriptPropertyName(name: string): string {
  return identifier.test(name) || computedProperty.test(name)
    ? name
    : JSON.stringify(name)
}

export function declaration(
  declaration: JSONOutput.DeclarationReflection,
): string | undefined {
  const { name } = declaration
  const isIdentifier = identifier.test(name)
  if (!reserved.has(name) && isIdentifier) {
    return formatDeclaration(declaration, name)
  }
  const binding = isIdentifier ? "_" + name : "_export"
  const signature = formatDeclaration(declaration, binding)
  return signature
    ? `${signature}\nexport { ${binding} as ${isIdentifier ? name : JSON.stringify(name)} }`
    : undefined
}

function formatDeclaration(
  declaration: JSONOutput.DeclarationReflection,
  name: string,
) {
  const typeParameters = formatTypeParameters(declaration.typeParameters)

  switch (declaration.kind) {
    case ReflectionKind.Function:
      return declaration.signatures
        ?.map(
          (signature) =>
            `declare function ${name}${formatDeclarationSignature(signature)}`,
        )
        .join("\n")
    case ReflectionKind.Variable:
      return declaration.type === undefined
        ? undefined
        : `declare const ${name}: ${formatType(declaration.type)}`
    case ReflectionKind.Interface:
    case ReflectionKind.Class:
      return formatObjectDeclaration(declaration, name, typeParameters)
    case ReflectionKind.TypeAlias:
      if (declaration.type !== undefined) {
        return `type ${name}${typeParameters} = ${formatType(declaration.type)}`
      }
      return `type ${name}${typeParameters} = ${body(formatMembers(declaration))}`
    default:
      return undefined
  }
}

// A mixin can leave TypeDoc with a structural instance type instead of a
// superclass constructor. Merge it into the instance side of the declaration
// without inventing a runtime superclass or dropping constructor/static members.
function formatObjectDeclaration(
  declaration: JSONOutput.DeclarationReflection,
  name: string,
  parameters: string,
) {
  const head = name + parameters
  const args = declaration.typeParameters?.map((parameter) => parameter.name)
  const self = args?.length ? `${name}<${args.join(", ")}>` : name
  const members = formatMembers(declaration)
  const inherited: Array<string> = []
  const references: Array<string> = []
  let structural = false
  function addBase(base: JSONOutput.SomeType): void {
    switch (base.type) {
      case "intersection":
        structural = true
        base.types.forEach(addBase)
        break
      case "reflection":
        structural = true
        inherited.push(...formatMembers(base.declaration))
        break
      case "reference":
        references.push(formatReference(base, 0, self))
        break
      // An unresolved base such as intrinsic "any" names no constructor.
    }
  }
  declaration.extendedTypes?.forEach(addBase)
  const extended = references.length ? ` extends ${references.join(", ")}` : ""
  if (declaration.kind === ReflectionKind.Interface) {
    return `interface ${head}${extended} ${body([...inherited, ...members])}`
  }
  const implemented = declaration.implementedTypes?.length
    ? ` implements ${declaration.implementedTypes.map((type) => formatType(type)).join(", ")}`
    : ""
  const value = `declare class ${head}${structural ? "" : extended}${implemented} ${body(members)}`
  return structural && (inherited.length || extended)
    ? `${value}\ninterface ${head}${extended} ${body(inherited)}`
    : value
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

function formatReference(
  value: JSONOutput.ReferenceType,
  depth: number,
  self: string | undefined,
) {
  if (!value.typeArguments?.length) {
    return value.name
  }
  // A heritage clause cannot refer to the instance using polymorphic "this".
  const args = value.typeArguments.map((argument) =>
    self && argument.type === "intrinsic" && argument.name === "this"
      ? self
      : formatType(argument, depth + 1),
  )
  return `${value.name}<${args.join(", ")}>`
}

function formatMembers(declaration: JSONOutput.DeclarationReflection) {
  return [
    ...(declaration.signatures ?? []).map(
      (signature) => `${formatDeclarationSignature(signature)};`,
    ),
    ...(declaration.indexSignatures ?? []).map(formatIndexSignature),
    ...(declaration.children ?? [])
      .filter((child) => child.flags.isInherited !== true)
      .flatMap(formatMember),
  ]
}

function body(members: ReadonlyArray<string>) {
  if (members.length === 0) {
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
  const name = typescriptPropertyName(member.name)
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
      return value.name
    case "unknown":
      // TypeDoc emits an ellipsis when its conversion depth limit is reached.
      return value.name === "..." ? "unknown /*…*/" : value.name
    case "reference":
      return formatReference(value, depth, undefined)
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
      return body(formatMembers(value.declaration))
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
