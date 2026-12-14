import { assert, test } from "vite-plus/test"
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
function print(type: unknown) {
  const project = Schema.decodeUnknownSync(TypeDoc.ProjectReflection)({
    ...node,
    schemaVersion: "2.0",
    variant: "project",
    kind: ReflectionKind.Project,
    children: [{ ...node, type }],
  })
  const alias = project.children?.[0]
  assert.isDefined(alias)
  return Signature.declaration(alias)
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
