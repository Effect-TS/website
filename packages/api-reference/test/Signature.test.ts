import { assert, test } from "vite-plus/test"
import * as TypeScript from "typescript"
import { ReflectionKind } from "typedoc"
import * as Schema from "effect/Schema"
import * as TypeDoc from "../src/TypeDoc.ts"
import * as Signature from "../src/Signature.ts"

const node = {
  id: 1,
  name: "Example",
  flags: {},
  variant: "declaration",
  kind: ReflectionKind.TypeAlias,
}
const t = { type: "reference", name: "T" }
function printDeclaration(fields: object) {
  const project = Schema.decodeUnknownSync(TypeDoc.ProjectReflection)({
    ...node,
    schemaVersion: "2.0",
    variant: "project",
    kind: ReflectionKind.Project,
    children: [{ ...node, ...fields }],
  })
  const alias = project.children?.[0]
  assert.isDefined(alias)
  const signature = Signature.declaration(alias)
  assert.isDefined(signature)
  const { diagnostics } = TypeScript.transpileModule(signature, {
    reportDiagnostics: true,
    compilerOptions: {
      target: TypeScript.ScriptTarget.ESNext,
      module: TypeScript.ModuleKind.ESNext,
    },
  })
  assert.deepEqual(
    diagnostics?.map((d) => d.messageText),
    [],
    signature,
  )
  return signature
}

function print(type: unknown) {
  return printDeclaration({ type })
}

test("preserves mapped modifiers and key remapping", () => {
  const mapped = {
    type: "mapped",
    parameter: "P",
    parameterType: { type: "typeOperator", operator: "keyof", target: t },
    templateType: {
      type: "indexedAccess",
      objectType: t,
      indexType: { type: "reference", name: "P" },
    },
  }
  assert.equal(
    print({ ...mapped, readonlyModifier: "-" }),
    "type Example = { -readonly [P in keyof T]: T[P] }",
  )
  assert.equal(
    print({
      ...mapped,
      readonlyModifier: "+",
      optionalModifier: "+",
      nameType: t,
    }),
    "type Example = { readonly [P in keyof T as T]?: T[P] }",
  )
  assert.throws(() => print({ ...mapped, optionalModifier: true }))
})

test("groups overloads and unions before intersections and indexed access", () => {
  const fn = {
    type: "reflection",
    declaration: {
      ...node,
      signatures: [
        {
          ...node,
          variant: "signature",
          kind: ReflectionKind.CallSignature,
          type: t,
        },
      ],
    },
  }
  const union = { type: "union", types: [t, fn] }
  assert.equal(
    print({ type: "intersection", types: [fn, fn] }),
    "type Example = (() => T) & (() => T)",
  )
  assert.equal(
    print({ type: "indexedAccess", objectType: union, indexType: t }),
    "type Example = (T | (() => T))[T]",
  )
})

test("aliases reserved exports without renaming the public API or losing overloads", () => {
  assert.equal(
    printDeclaration({ kind: ReflectionKind.Variable, name: "void", type: t }),
    "declare const _void: T\nexport { _void as void }",
  )
  const signature = {
    ...node,
    variant: "signature",
    kind: ReflectionKind.CallSignature,
    type: t,
  }
  assert.equal(
    printDeclaration({
      kind: ReflectionKind.Function,
      name: "case",
      signatures: [signature, signature],
    }),
    "declare function _case(): T\ndeclare function _case(): T\nexport { _case as case }",
  )
})

test("marks TypeDoc's depth placeholder without modifying literals", () => {
  assert.equal(
    print({
      type: "tuple",
      elements: [
        { type: "unknown", name: "..." },
        { type: "literal", value: "..." },
      ],
    }),
    'type Example = [unknown /*…*/, "..."]',
  )
})

test("preserves class constructors and merges anonymous bases on the instance side", () => {
  const property = {
    ...node,
    kind: ReflectionKind.Property,
    name: "_tag",
    flags: { isReadonly: true },
    type: { type: "literal", value: "Example" },
  }
  const inherited = {
    type: "reflection",
    declaration: { ...node, children: [property] },
  }
  const base = {
    type: "reference",
    name: "YieldableError",
    typeArguments: [{ type: "intrinsic", name: "this" }],
  }
  const klass = {
    kind: ReflectionKind.Class,
    typeParameters: [
      {
        ...node,
        variant: "typeParam",
        name: "T",
        kind: ReflectionKind.TypeParameter,
      },
    ],
    children: [
      {
        ...node,
        kind: ReflectionKind.Constructor,
        signatures: [
          {
            ...node,
            variant: "signature",
            kind: ReflectionKind.ConstructorSignature,
          },
        ],
      },
    ],
  }
  assert.equal(
    printDeclaration({
      ...klass,
      extendedTypes: [{ type: "intersection", types: [base, inherited] }],
    }),
    'declare class Example<T> {\n  constructor();\n}\ninterface Example<T> extends YieldableError<Example<T>> {\n  readonly _tag: "Example";\n}',
  )
  assert.equal(
    printDeclaration({ ...klass, extendedTypes: [inherited] }),
    'declare class Example<T> {\n  constructor();\n}\ninterface Example<T> {\n  readonly _tag: "Example";\n}',
  )
  assert.equal(
    printDeclaration({
      ...klass,
      extendedTypes: [{ type: "reference", name: "Base" }],
    }),
    "declare class Example<T> extends Base {\n  constructor();\n}",
  )
  assert.equal(
    printDeclaration({
      ...klass,
      extendedTypes: [{ type: "intrinsic", name: "any" }],
    }),
    "declare class Example<T> {\n  constructor();\n}",
  )
})

test("quotes TypeDoc property names and preserves computed keys", () => {
  const children = ["value", "[TypeId]", "~effect/LayerRef"].map((name) => ({
    ...node,
    kind: ReflectionKind.Property,
    name,
    type: t,
  }))
  assert.equal(
    printDeclaration({ kind: ReflectionKind.Interface, children }),
    'interface Example {\n  value: T;\n  [TypeId]: T;\n  "~effect/LayerRef": T;\n}',
  )
})
