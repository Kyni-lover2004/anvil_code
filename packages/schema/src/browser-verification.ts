export * as BrowserVerification from "./browser-verification.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

export const Status = Schema.Literals(["pending", "satisfied", "failed"])
export type Status = typeof Status.Type

export interface State extends Schema.Schema.Type<typeof State> {}
export const State = Schema.Struct({
  status: Status,
  /** Workspace files with UI-affecting edits since the last successful browser verification. */
  files: Schema.Array(Schema.String),
  /** Synthetic continuation messages sent for this verification cycle. */
  attempts: Schema.Number,
  /** Why verification failed, or the last failure detail. */
  diagnostic: optional(Schema.String),
  updatedAt: Schema.Number,
}).annotate({ identifier: "BrowserVerification.State" })
