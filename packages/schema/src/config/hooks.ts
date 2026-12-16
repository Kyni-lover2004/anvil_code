export * as ConfigHook from "./hooks.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

export const Event = Schema.Literals([
  "session.prompt",
  "session.idle",
  "tool.execute.before",
  "tool.execute.after",
  "shell.create.before",
]).annotate({
  identifier: "Config.Hook.Event",
  description: "Lifecycle point where a configured shell hook runs.",
})
export type Event = typeof Event.Type

export class Info extends Schema.Class<Info>("Config.Hook")({
  event: Event,
  command: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(8192)).annotate({
    description: "Shell command run for the hook, executed in the workspace directory.",
  }),
  timeout: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 600000 })).pipe(optional).annotate({
    description: "Maximum run time in milliseconds before the hook process is stopped.",
  }),
  matcher: Schema.String.pipe(optional).annotate({
    description: "Optional regular expression matched against the tool name, shell command, or prompt text.",
  }),
  description: Schema.String.pipe(optional),
}) {}
