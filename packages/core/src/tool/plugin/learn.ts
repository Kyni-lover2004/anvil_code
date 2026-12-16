export * as LearnTool from "./learn.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, Schema } from "effect"
import { Form } from "../../form.js"
import { InstructionDiscovery } from "../../instruction-discovery.js"
import { Location } from "../../location.js"
import * as Memory from "../../memory.js"
import { Permission } from "../../permission.js"

export const name = "learn"

export const description = `Turn a user correction, preference, or fixed mistake into durable project or user knowledge after validating and showing the user a preview to confirm or edit.

Use kind "rule" for one concise, durable instruction that fits in a single bullet under 1024 bytes. Use kind "skill" for a reusable multi-step workflow stored as a project or user SKILL.md. The tool validates the content, shows a preview form, lets the user edit or cancel, and only then writes to the memory store or skill directory.`

export const Input = Schema.Struct({
  kind: Schema.Literals(["rule", "skill"]).annotate({
    description: 'What to save: "rule" for a one-line memory entry, "skill" for a reusable workflow skill',
  }),
  scope: Schema.optionalKey(Schema.Literals(["project", "user"])).annotate({
    description: 'Where to save: "project" (default) or "user" for knowledge shared across projects',
  }),
  text: Schema.optionalKey(Schema.String).annotate({
    description: "Rule text for kind=rule. One concise durable instruction, at most 1024 bytes",
  }),
  name: Schema.optionalKey(Schema.String).annotate({
    description: "Skill name for kind=skill: lowercase kebab-case, at most 64 characters",
  }),
  description: Schema.optionalKey(Schema.String).annotate({
    description: "Skill description for kind=skill: when to use it, at most 500 bytes",
  }),
  content: Schema.optionalKey(Schema.String).annotate({
    description: "Skill body Markdown for kind=skill. May be omitted for kind=rule, which uses text",
  }),
})

export const Output = Schema.Struct({
  kind: Schema.Literals(["rule", "skill"]),
  scope: Schema.Literals(["project", "user"]),
  path: Schema.String,
  status: Schema.Literals(["saved", "deduplicated", "unchanged"]),
  message: Schema.String,
})
export type Output = typeof Output.Type

type Draft =
  | { readonly kind: "rule"; readonly entry: string }
  | { readonly kind: "skill"; readonly skill: Memory.SkillDraft }

const answerText = (value: Form.Answer[string] | undefined) => {
  if (value === undefined) return ""
  if (Array.isArray(value)) return value.join(", ")
  return String(value)
}

export const Plugin = {
  id: "opencode.tool.learn",
  effect: Effect.fn("LearnTool.Plugin")(function* (ctx: Context) {
    const discovery = yield* InstructionDiscovery.Service
    const fs = yield* FSUtil.Service
    const forms = yield* Form.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false, permission: "edit" },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const scope = input.scope ?? "project"
              const roots: Memory.Roots = {
                projectDirectory: location.project.directory,
                configDirectory: global.config,
                home: global.home,
              }
              let draft: Draft
              if (input.kind === "rule") {
                const text = input.text ?? input.content
                if (text === undefined)
                  return yield* new ToolFailure({ message: 'kind="rule" requires text (or content)' })
                const validated = Memory.validateEntry(text)
                if (!validated.ok) return yield* new ToolFailure({ message: `Invalid rule: ${validated.message}` })
                draft = { kind: "rule", entry: validated.value }
              } else {
                if (input.name === undefined || input.description === undefined || input.content === undefined)
                  return yield* new ToolFailure({
                    message: 'kind="skill" requires name, description, and content',
                  })
                const validated = Memory.validateSkill({
                  name: input.name,
                  description: input.description,
                  content: input.content,
                })
                if (!validated.ok) return yield* new ToolFailure({ message: `Invalid skill: ${validated.message}` })
                draft = { kind: "skill", skill: validated.value }
              }

              const targetFor = (value: Draft) =>
                value.kind === "rule"
                  ? Memory.storeFor(scope, roots).file
                  : Memory.skillPath(scope, roots, value.skill.name)
              const target = targetFor(draft)
              const fields: Form.Fields = [
                {
                  key: "action",
                  title: "Action",
                  type: "string",
                  required: true,
                  custom: false,
                  default: "save",
                  options: [
                    { value: "save", label: "Save" },
                    { value: "cancel", label: "Cancel" },
                  ],
                },
                ...(draft.kind === "skill"
                  ? [
                      {
                        key: "name",
                        title: "Skill name",
                        description: "Lowercase kebab-case skill directory name",
                        type: "string" as const,
                        required: true,
                        custom: true,
                        default: draft.skill.name,
                      },
                      {
                        key: "description",
                        title: "Skill description",
                        description: "Short description of when to use this skill",
                        type: "string" as const,
                        required: true,
                        custom: true,
                        default: draft.skill.description,
                      },
                    ]
                  : []),
                {
                  key: "content",
                  title: draft.kind === "rule" ? "Rule" : "Skill content",
                  description: `Preview for ${target}`,
                  type: "string",
                  required: true,
                  custom: true,
                  default: draft.kind === "rule" ? draft.entry : draft.skill.content,
                },
              ]
              const state = yield* forms
                .ask({
                  sessionID: context.sessionID,
                  title: draft.kind === "rule" ? `Learn ${scope} rule` : `Learn ${scope} skill`,
                  metadata: {
                    kind: "learn",
                    target: draft.kind,
                    scope,
                    path: target,
                    tool: { messageID: context.messageID, id: context.id },
                  },
                  fields,
                })
                .pipe(Effect.orDie)

              if (state.status === "cancelled")
                return yield* new ToolFailure({ message: state.message ?? "Learning cancelled" })
              if (answerText(state.answer.action) !== "save")
                return yield* new ToolFailure({ message: "Learning cancelled by the user" })

              const content = answerText(state.answer.content)
              if (draft.kind === "rule") {
                const validated = Memory.validateEntry(content)
                if (!validated.ok)
                  return yield* new ToolFailure({ message: `Invalid rule: ${validated.message}` })
                const store = Memory.storeFor(scope, roots)
                yield* permission
                  .assert({
                    action: "edit",
                    resources: [store.file],
                    ...Permission.invocation(context),
                  })
                  .pipe(
                    Effect.mapError(
                      (error) => new ToolFailure({ message: "Permission denied: learn", error }),
                    ),
                  )
                const result = yield* Memory.addEntry(fs, store, validated.value).pipe(
                  Effect.mapError((error) => new ToolFailure({ message: error.message, error })),
                )
                yield* discovery.reload()
                const status = result.status === "added" ? ("saved" as const) : ("deduplicated" as const)
                const message =
                  result.status === "added"
                    ? `Saved ${scope} rule to ${result.path}.`
                    : `Rule already existed in ${result.path}; it is now the newest entry.`
                const output: Output = { kind: "rule", scope, path: result.path, status, message }
                return {
                  output,
                  content: message,
                  metadata: { kind: "rule", scope, path: result.path, status },
                }
              }

              const validated = Memory.validateSkill({
                name: answerText(state.answer.name),
                description: answerText(state.answer.description),
                content,
              })
              if (!validated.ok)
                return yield* new ToolFailure({ message: `Invalid skill: ${validated.message}` })
              const skillPath = Memory.skillPath(scope, roots, validated.value.name)
              yield* permission
                .assert({
                  action: "edit",
                  resources: [skillPath],
                  ...Permission.invocation(context),
                })
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: "Permission denied: learn", error }),
                  ),
                )
              const result = yield* Memory.writeSkill(fs, {
                scope,
                roots,
                skill: validated.value,
              }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error })))
              yield* discovery.reload()
              const status = result.changed ? ("saved" as const) : ("unchanged" as const)
              const message = result.changed
                ? `${result.overwritten ? "Updated" : "Saved"} ${scope} skill at ${result.path}.`
                : `Skill ${validated.value.name} is unchanged at ${result.path}.`
              const output: Output = { kind: "skill", scope, path: result.path, status, message }
              return {
                output,
                content: message,
                metadata: { kind: "skill", scope, path: result.path, status },
              }
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
