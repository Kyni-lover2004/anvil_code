export * as ConfigBrowser from "./browser.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

export const Verification = Schema.Literals(["off", "auto", "required"])
export type Verification = typeof Verification.Type

export class Info extends Schema.Class<Info>("Config.Browser.Info")({
  verification: Verification.pipe(optional).annotate({
    description:
      'Require browser verification after UI-affecting edits. "auto" requires it when a browser is attached to the session (default), "required" always requires it, and "off" disables it.',
  }),
}) {}
