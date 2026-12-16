export * as CodeIndexTools from "./code-index.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema, Stream } from "effect"
import { CodeIndex } from "../../code-index.js"
import { FileAccess } from "../../file-access.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { SessionSchema } from "../../session/schema.js"
import { toolFailure } from "../runtime.js"

const ModelInput = Schema.optionalKey(Schema.String).annotate({
  description:
    'NEVER set this unless the user explicitly asks for a particular embedding model or variant. The value is written as "providerID/modelID", or "providerID/modelID#variant". Do not guess the ID: look it up with the models tool using type: "embedding", filtering to your own provider first.',
})

const IndexInput = Schema.Struct({
  model: ModelInput,
  force: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Re-embed every file even when its content hash and model match the stored index. Default false.",
  }),
  maxFiles: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 }))).annotate({
    description: "Maximum number of files to visit in this run. Default 1000.",
  }),
})

const SearchInput = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "What to find, written as a question or a description of behavior rather than keywords alone.",
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description: "Limit results to this project-relative file or directory prefix.",
  }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))).annotate({
    description: "Maximum number of chunks to return. Default 10.",
  }),
  model: ModelInput,
})

const IndexOutput = Schema.Struct({
  indexedFiles: Schema.Number,
  skippedFiles: Schema.Number,
  removedFiles: Schema.Number,
  chunks: Schema.Number,
  model: Schema.String,
})

const SearchOutput = Schema.Array(
  Schema.Struct({
    path: Schema.String,
    startLine: Schema.Number,
    endLine: Schema.Number,
    score: Schema.Number,
    text: Schema.String,
  }),
)

export const Plugin = {
  id: "opencode.tool.code-index",
  effect: Effect.fn("CodeIndexTools.Plugin")(function* (ctx: Context) {
    const code = yield* CodeIndex.Service
    const access = yield* FileAccess.Service
    const models = yield* Model.Service
    const permission = yield* Permission.Service

    const resolveModel = Effect.fn("CodeIndexTools.resolveModel")(function* (
      input: string | undefined,
      sessionID: SessionSchema.ID,
    ) {
      const available = yield* models.available(["embedding"])
      if (!input) {
        const providerID = (yield* ctx.session.get({ sessionID })).model?.providerID
        const model = available.find((item) => item.providerID === providerID) ?? available[0]
        if (!model) return yield* new ToolFailure({ message: "No embedding model is available." })
        return { providerID: model.providerID, id: model.id }
      }
      const ref = yield* Effect.try({
        try: () => Model.Ref.parse(input),
        catch: () =>
          new ToolFailure({
            message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
          }),
      })
      const model = available.find((item) => item.providerID === ref.providerID && item.id === ref.id)
      if (!model)
        return yield* new ToolFailure({
          message: `Model "${ref.providerID}/${ref.id}" is not an available embedding model. Use the models tool with type: "embedding" to see what is available.`,
        })
      if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
        return yield* new ToolFailure({
          message:
            model.variants.length === 0
              ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
              : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
        })
      return { providerID: model.providerID, id: model.id, ...(ref.variant ? { variant: ref.variant } : {}) }
    })

    const wanted = models.available(["embedding"]).pipe(Effect.map((available) => available.length > 0))
    let enabled = false
    const refresh = wanted.pipe(
      Effect.flatMap((next) => {
        if (next === enabled) return Effect.void
        enabled = next
        return ctx.tool.reload()
      }),
    )
    yield* ctx.event.subscribe({ types: ["model.updated"] }).pipe(
      Stream.runForEach(() => refresh),
      Effect.forkScoped({ startImmediately: true }),
    )
    enabled = yield* wanted

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled) return
        editor.add({
          name: "index",
          description:
            "Build or refresh the semantic code index for this project. Splits source files into line-ranged chunks, embeds them with an embedding model, and stores the vectors in the local database. Later runs only embed new or changed files unless force is true.",
          input: IndexInput,
          output: IndexOutput,
          options: { namespace: "opencode.code", codemode: { idempotent: false } },
          execute: (input, context) =>
            Effect.gen(function* () {
              const model = yield* resolveModel(input.model, context.sessionID)
              const target = yield* access.resolve({ path: ".", kind: "directory" })
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: "read",
                resources: [target.resource],
                save: ["*"],
                metadata: { ...input, model: `${model.providerID}/${model.id}` },
                ...Permission.invocation(context),
              })
              return yield* code.index({
                model,
                force: input.force,
                maxFiles: input.maxFiles,
              })
            }).pipe(
              Effect.map((output) => ({ output, metadata: { ...output } })),
              Effect.mapError(toolFailure("Unable to index code")),
            ),
        })
        editor.add({
          name: "search",
          description:
            "Search this project's code by meaning using the semantic code index. Returns the closest chunks with file path, line range and a similarity score. Run opencode.code.index first when the index is missing or stale; fall back to grep for exact identifiers.",
          input: SearchInput,
          output: SearchOutput,
          options: { namespace: "opencode.code", codemode: { idempotent: true } },
          execute: (input, context) =>
            Effect.gen(function* () {
              const model = yield* resolveModel(input.model, context.sessionID)
              return yield* code.search({
                model,
                query: input.query,
                path: input.path,
                limit: input.limit,
              })
            }).pipe(
              Effect.map((output) => ({ output, metadata: { count: output.length } })),
              Effect.mapError(toolFailure("Unable to search the code index")),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}
