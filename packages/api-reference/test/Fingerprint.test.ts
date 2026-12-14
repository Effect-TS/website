import { assert, it } from "@effect/vitest"
import * as TypeDoc from "../src/TypeDoc.ts"
import { Schema } from "effect"

const project = (
  id: number,
  options: {
    target?: number
    example?: string
    line?: number
    external?: string
    type?: string
    generated?: number
    nested?: string
  } = {},
) =>
  Schema.decodeUnknownSync(TypeDoc.ProjectReflection)({
    schemaVersion: "2.0",
    variant: "project",
    id,
    name: "effect",
    kind: 1,
    flags: {},
    children: [
      {
        id: id + 1,
        name: "Array",
        variant: "declaration",
        kind: 2,
        flags: {},
        groups: [{ children: [options.generated] }],
        categories: [{ children: [options.generated] }],
        children: [
          {
            id: id + 2,
            variant: "declaration",
            kind: 64,
            flags: {},
            name: "map",
            children: [
              {
                id: id + 4,
                name: "nested",
                variant: "declaration",
                kind: 32,
                flags: {},
                comment: {
                  summary: [{ kind: "text", text: options.nested ?? "" }],
                },
              },
            ],
            comment: {
              summary: [
                {
                  kind: "inline-tag",
                  tag: "@link",
                  text: "map",
                  target: options.target ?? id + 2,
                },
              ],
            },
            signatures: [
              {
                id: id + 3,
                name: "map",
                variant: "signature",
                kind: 4096,
                flags: {},
                type: { type: "intrinsic", name: options.type ?? "string" },
                sources: [
                  {
                    fileName: "src/Array.ts",
                    line: options.line ?? 10,
                    character: 1,
                    url:
                      options.external ??
                      "https://github.com/Effect-TS/effect/blob/" +
                        String(id).padStart(40, "0") +
                        "/src/Array.ts#L10",
                  },
                ],
                comment: {
                  summary: [],
                  blockTags: [
                    {
                      tag: "@example",
                      content: [
                        { kind: "code", text: options.example ?? "map(a, b)" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  })

it("preserves link identity across shifts without modifying TypeDoc output", () => {
  const reflection = project(10)
  const bytes = JSON.stringify(reflection)
  const original = TypeDoc.fingerprint(reflection)
  assert.equal(JSON.stringify(reflection), bytes)
  assert.equal(TypeDoc.fingerprint(project(20)), original)
  assert.notEqual(TypeDoc.fingerprint(project(20, { target: 12 })), original)
  assert.notEqual(
    TypeDoc.fingerprint(project(20, { target: 19 })),
    TypeDoc.fingerprint(project(20, { target: -1 })),
  )
})

it("tracks overloads, examples, source coordinates and external URLs", () => {
  const original = TypeDoc.fingerprint(project(10))
  for (const change of [
    { type: "number" },
    { example: "map(a, c)" },
    { line: 11 },
    { external: "https://example.org/Array.ts" },
  ]) {
    assert.notEqual(TypeDoc.fingerprint(project(10, change)), original)
  }
})

it("ignores generated navigation and comments outside the rendered documentation owners", () => {
  assert.equal(
    TypeDoc.fingerprint(project(20, { generated: 1, nested: "old" })),
    TypeDoc.fingerprint(project(20, { generated: 2, nested: "new" })),
  )
})
