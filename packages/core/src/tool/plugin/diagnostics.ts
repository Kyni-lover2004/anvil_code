export * as DiagnosticsTool from "./diagnostics.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { FileAccess } from "../../file-access.js"
import { Lsp } from "../../lsp.js"
import { toolFailure } from "../runtime.js"

export const name = "diagnostics"

const Severity = Schema.Literals(["error", "warning", "information", "hint"])

export const Input = Schema.Struct({
  path: Schema.String.annotate({ description: "File to check" }),
})

export const Output = Schema.Struct({
  path: Schema.String,
  diagnostics: Schema.Array(
    Schema.Struct({
      line: Schema.Int.annotate({ description: "The diagnostic's line, 1-based" }),
      character: Schema.Int.annotate({ description: "The diagnostic's column, 1-based" }),
      severity: Severity,
      message: Schema.String,
      source: Schema.String.pipe(Schema.optional),
    }),
  ),
})

export const Plugin = {
  id: "opencode.tool.diagnostics",
  effect: Effect.fn("DiagnosticsTool.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const lsp = yield* Lsp.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: [
            "Report the language-server diagnostics for one file, such as type errors, unresolved imports, and lint findings.",
            "edit, write, and multi_edit already show fresh diagnostics for the file they changed, so call this only to check a file those tools did not just touch.",
            "Requires an \"lsp\" config entry whose extensions cover the file; without one the call fails and changes nothing.",
          ].join(" "),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const target = yield* access.authorizeRead(input.path, context)
              const diagnostics = yield* lsp.report(target)
              if (diagnostics === undefined)
                return yield* new ToolFailure({
                  message: `No language server is configured for ${input.path}. Add an "lsp" entry covering its extension to enable diagnostics.`,
                })
              const shown = diagnostics.slice(0, Lsp.MAX_TOOL_DIAGNOSTICS)
              const lines = shown.map(
                (diagnostic) =>
                  `${target.resource}:${diagnostic.line}:${diagnostic.character} ${diagnostic.severity}: ${diagnostic.message}` +
                  (diagnostic.source === undefined ? "" : ` (${diagnostic.source})`),
              )
              const content = [
                shown.length === 0 ? `No diagnostics reported for ${target.resource}` : `Diagnostics for ${target.resource}:`,
                ...lines,
                ...(diagnostics.length > shown.length
                  ? [`${diagnostics.length - shown.length} more diagnostics not shown`]
                  : []),
              ].join("\n")
              return {
                output: {
                  path: target.resource,
                  diagnostics: shown.map((diagnostic) => ({
                    line: diagnostic.line,
                    character: diagnostic.character,
                    severity: diagnostic.severity,
                    message: diagnostic.message,
                    ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
                  })),
                },
                content,
                metadata: { total: diagnostics.length },
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to check ${input.path}`))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
