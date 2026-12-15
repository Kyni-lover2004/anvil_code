export * as MultiEditTool from "./multi-edit.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Option, Schema } from "effect"
import { FileMutation } from "../../file-mutation.js"
import { FileWrite } from "../../file-write.js"
import { Flag } from "../../flag.js"
import { Lsp } from "../../lsp.js"
import { toolFailure } from "../runtime.js"
import { Input as EditInput, prepare } from "./edit.js"
import { fileDiff } from "./file-diff.js"

export const name = "multi_edit"
export const Input = Schema.Struct({
  path: Schema.String.annotate({ description: "File to edit" }),
  edits: Schema.Array(
    Schema.Struct({
      oldString: EditInput.fields.oldString,
      newString: EditInput.fields.newString,
      replaceAll: EditInput.fields.replaceAll,
    }),
  )
    .check(Schema.isMinLength(1), Schema.isMaxLength(100))
    .annotate({ description: "Ordered replacements in this file; all must succeed before the file is written." }),
})

export const Plugin = {
  id: "opencode.tool.multi_edit",
  effect: Effect.fn("MultiEditTool.Plugin")(function* (ctx: Context) {
    const fileMutation = yield* FileMutation.Service
    const fileWrite = yield* FileWrite.Service
    const flags = yield* Flag.Service
    const lsp = Option.getOrUndefined(yield* Effect.serviceOption(Lsp.Service))
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? { codemode: { pinned: true }, permission: "edit" }
            : { codemode: false, permission: "edit" },
          description:
            "Apply multiple ordered text replacements to one file in one call. Changes are prepared together and written only if every edit succeeds; the file is formatted once.",
          input: Input,
          output: Schema.String,
          execute: (input, context) =>
            Effect.gen(function* () {
              const target = yield* fileWrite.target(input.path, context)
              const original = yield* FileMutation.readEditableText(target.environment.files, target.absolute).pipe(
                Effect.catchTag(
                  "Environment.NotFound",
                  () => Effect.fail(new ToolFailure({ message: `File not found: ${input.path}` })),
                ),
              )
              let text = original.text
              let count = 0
              for (const [index, edit] of input.edits.entries()) {
                const next = prepare(text, { ...edit, path: input.path })
                if ("error" in next)
                  return yield* new ToolFailure({
                    message: `Edit ${index + 1}: ${next.error}${"hint" in next && next.hint ? `\n${next.hint}` : ""}`,
                  })
                text = next.text
                count += next.count
              }
              const preview = fileDiff(target.resource, original.text, text)
              yield* fileWrite.authorize(target, context, preview)
              const result = yield* fileWrite.commit(target, text)
              const formatted =
                result.formatted ?? (yield* FileMutation.readText(target.environment.files, target.absolute)).text
              // Diagnostics are a report, never a gate: a broken or slow server costs nothing here.
              const diagnostics = lsp ? yield* lsp.report(target) : undefined
              const section = Lsp.section(result.resource, diagnostics ?? [])
              return {
                output: `Edited ${result.resource} (${count} replacements)` + (section ? `\n\n${section}` : ""),
                metadata: {
                  files: [
                    formatted === text && result.resource === target.resource
                      ? preview
                      : fileDiff(result.resource, original.text, formatted),
                  ],
                },
              }
            }).pipe(fileMutation.withLock([input.path]), Effect.mapError(toolFailure(`Unable to edit ${input.path}`))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
