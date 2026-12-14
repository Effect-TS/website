import { assert, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import * as TypeDoc from "../src/TypeDoc.ts"
import * as Fingerprint from "../src/Fingerprint.ts"

const decode = Schema.decodeUnknownSync(TypeDoc.ProjectReflection)
const project = {
  schemaVersion: "2.0",
  variant: "project",
  name: "effect",
  id: 1,
  kind: 1,
  flags: {},
}
const declaration = {
  id: 2,
  name: "Array",
  variant: "declaration",
  kind: 2,
  flags: {},
}

it("accepts legacy projects and retains extra fields, object identity and property order", () => {
  assert.isTrue(Object.is(decode(project), project))
  const input = {
    ...project,
    files: { custom: true },
    children: [{ ...declaration, extension: "preserved", children: [] }],
  }
  const bytes = JSON.stringify(input)
  const result = decode(input)
  assert.isTrue(Object.is(result, input))
  assert.equal(JSON.stringify(result), bytes)
  assert.notEqual(
    Fingerprint.fingerprint(result),
    Fingerprint.fingerprint(
      decode({
        ...input,
        children: [{ ...input.children[0], extension: "changed" }],
      }),
    ),
  )
})

it("rejects malformed recursive reflections, comments, source positions and type expressions", () => {
  const valid = Schema.is(TypeDoc.ProjectReflection)
  assert.isFalse(valid({ ...project, children: "oops" }))
  assert.isFalse(valid({ ...project, flags: [] }))
  for (const change of [
    { children: [null] },
    {
      signatures: [
        { ...declaration, variant: "signature", parameters: "oops" },
      ],
    },
    { getSignature: { ...declaration, flags: { isStatic: 1 } } },
    {
      typeParameters: [
        { ...declaration, default: { type: "union", types: null } },
      ],
    },
    {
      comment: {
        summary: [
          {
            kind: "inline-tag",
            text: "x",
            tag: "@link",
            target: { packagePath: "src/Array.ts" },
          },
        ],
      },
    },
    {
      comment: {
        summary: [],
        blockTags: [{ tag: "@example", content: [{ kind: "code", text: 4 }] }],
      },
    },
    { sources: [{ line: "10", character: 1 }] },
    { type: { type: "intersection", types: [null] } },
    { type: { type: "reflection", declaration: {} } },
    { type: { type: "templateLiteral", head: "test", tail: [[null]] } },
    {
      type: {
        type: "reference",
        name: "Effect",
        typeArguments: [{ type: "union" }],
      },
    },
  ]) {
    assert.isFalse(
      valid({ ...project, children: [{ ...declaration, ...change }] }),
      JSON.stringify(change),
    )
  }
})
