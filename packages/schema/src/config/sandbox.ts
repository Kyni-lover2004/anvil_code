export * as ConfigSandbox from "./sandbox.js"

import { Schema } from "effect"
import { optional, AbsolutePath } from "../schema.js"

export const Mode = Schema.Literals(["workspace-write", "read-only"])
export type Mode = typeof Mode.Type

export class Info extends Schema.Class<Info>("Config.Sandbox.Info")({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description: "Enforce a local shell sandbox. Defaults to true when this object is present; set false to disable.",
  }),
  mode: Mode.pipe(optional).annotate({
    description:
      "Sandbox policy. workspace-write allows writes inside the command working directory, temporary directories, and any configured writable paths. read-only denies filesystem writes except /dev/null. Defaults to workspace-write.",
  }),
  allow_network: Schema.Boolean.pipe(optional).annotate({
    description: "Allow outbound network access inside the sandbox. Defaults to false.",
  }),
  writable: AbsolutePath.pipe(Schema.Array, optional).annotate({
    description:
      "Additional absolute paths writable in workspace-write mode. Each path must already exist when a sandboxed command starts.",
  }),
}) {}
