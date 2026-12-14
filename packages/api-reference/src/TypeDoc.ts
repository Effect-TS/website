import * as Ajv from "ajv/dist/2020.js"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as SchemaParser from "effect/SchemaParser"
import type * as TypeDoc from "typedoc"

export type ProjectReflection = TypeDoc.JSONOutput.ProjectReflection

function commentSchema() {
  const target = Schema.Union([
    Schema.Int,
    Schema.String,
    Schema.Struct({
      packageName: Schema.String,
      packagePath: Schema.String,
      qualifiedName: Schema.String,
    }),
  ])
  const parts = Schema.Array(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literals(["text", "code", "relative-link"]),
        text: Schema.String,
      }),
      Schema.Struct({
        kind: Schema.Literal("inline-tag"),
        tag: Schema.String,
        text: Schema.String,
        tsLinkText: Schema.optionalKey(Schema.String),
        target: Schema.optionalKey(target),
      }),
    ]),
  )
  return Schema.Struct({
    summary: parts,
    blockTags: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          tag: Schema.String,
          name: Schema.optionalKey(Schema.String),
          content: parts,
        }),
      ),
    ),
  })
}

// Type expressions can contain declarations, which in turn reference types.
function typeNode(type: Schema.Codec<unknown>, node: Schema.Codec<unknown>) {
  const types = Schema.Array(type)
  return Schema.Union([
    Schema.Struct({
      type: Schema.Literals(["intrinsic", "unknown"]),
      name: Schema.String,
    }),
    Schema.Struct({
      type: Schema.Literal("reference"),
      name: Schema.String,
      typeArguments: Schema.optionalKey(types),
    }),
    Schema.Struct({
      type: Schema.Literals(["union", "intersection"]),
      types,
    }),
    Schema.Struct({
      type: Schema.Literals(["array", "optional", "rest"]),
      elementType: type,
    }),
    Schema.Struct({
      type: Schema.Literal("tuple"),
      elements: Schema.optionalKey(types),
    }),
    Schema.Struct({
      type: Schema.Literal("namedTupleMember"),
      name: Schema.String,
      element: type,
      isOptional: Schema.Boolean,
    }),
    Schema.Struct({ type: Schema.Literal("literal"), value: Schema.Unknown }),
    Schema.Struct({
      type: Schema.Literal("typeOperator"),
      operator: Schema.String,
      target: type,
    }),
    Schema.Struct({
      type: Schema.Literal("indexedAccess"),
      objectType: type,
      indexType: type,
    }),
    Schema.Struct({ type: Schema.Literal("query"), queryType: type }),
    Schema.Struct({ type: Schema.Literal("reflection"), declaration: node }),
    Schema.Struct({
      type: Schema.Literal("conditional"),
      checkType: type,
      extendsType: type,
      trueType: type,
      falseType: type,
    }),
    Schema.Struct({
      type: Schema.Literal("inferred"),
      name: Schema.String,
      constraint: Schema.optionalKey(type),
    }),
    Schema.Struct({
      type: Schema.Literal("predicate"),
      name: Schema.String,
      targetType: Schema.optionalKey(type),
      asserts: Schema.Boolean,
    }),
    Schema.Struct({
      type: Schema.Literal("templateLiteral"),
      head: Schema.String,
      tail: Schema.Array(Schema.Tuple([type, Schema.String])),
    }),
    Schema.Struct({
      type: Schema.Literal("mapped"),
      parameter: Schema.String,
      parameterType: type,
      templateType: type,
      nameType: Schema.optionalKey(type),
      optionalModifier: Schema.optionalKey(Schema.Literals(["+", "-"])),
      readonlyModifier: Schema.optionalKey(Schema.Literals(["+", "-"])),
    }),
  ])
}

function projectSchema() {
  const source = Schema.Struct({
    fileName: Schema.optionalKey(Schema.String),
    line: Schema.Int,
    character: Schema.Int,
    url: Schema.optionalKey(Schema.String),
  })

  const node = Schema.suspend((): Schema.Codec<unknown> => reflection)
  const type = Schema.suspend((): Schema.Codec<unknown> => typeNode(type, node))
  const children = Schema.optionalKey(Schema.Array(node))
  const fields = {
    id: Schema.Int,
    name: Schema.String,
    kind: Schema.Int,
    flags: Schema.Record(Schema.String, Schema.Boolean),
    comment: Schema.optionalKey(commentSchema()),
    sources: Schema.optionalKey(Schema.Array(source)),
    children,
    signatures: children,
    indexSignatures: children,
    parameters: children,
    typeParameters: children,
    getSignature: Schema.optionalKey(node),
    setSignature: Schema.optionalKey(node),
    type: Schema.optionalKey(type),
    default: Schema.optionalKey(type),
    extendedTypes: Schema.optionalKey(Schema.Array(type)),
    implementedTypes: Schema.optionalKey(Schema.Array(type)),
  }
  const reflection = Schema.Struct({
    ...fields,
    variant: Schema.Literals([
      "declaration",
      "signature",
      "reference",
      "param",
      "typeParam",
      "document",
    ]),
  })
  return Schema.Struct({
    ...fields,
    schemaVersion: Schema.Literal("2.0"),
    variant: Schema.Literal("project"),
  })
}

/**
 * Validate the renderer's view of a TypeDoc project. Keep the original object
 * so fingerprints include unmodeled fields in their original property order.
 * Metadata reads and warm cache hits never need to construct this validator.
 */
export const ProjectReflection = Schema.suspend(
  (): Schema.Codec<ProjectReflection> => {
    const project = projectSchema()
    // Large snapshots contain millions of recursive nodes. Compile a predicate
    // from the same schema and use Effect's path-aware decoder on failures.
    const { schema, definitions } = Schema.toJsonSchemaDocument(project)
    const valid = new Ajv.Ajv2020().compile<ProjectReflection>({
      ...schema,
      $defs: definitions,
    })
    const validate = SchemaParser.decodeUnknownEffect(project)
    return Schema.declareConstructor<ProjectReflection>()(
      [],
      () => (input, _ast, options) => {
        if (valid(input)) {
          return Effect.succeed(input)
        }
        return Effect.as(validate(input, options), input as ProjectReflection)
      },
    )
  },
)
