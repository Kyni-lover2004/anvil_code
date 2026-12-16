export * as PrLoop from "./pr-loop.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

export const Status = Schema.Literals(["active", "paused", "done"])
export type Status = typeof Status.Type

/** A PR/CI fix loop attached to one Session, stored in the plugin's own storage. */
export interface State extends Schema.Schema.Type<typeof State> {}
export const State = Schema.Struct({
  id: Schema.String,
  /** The PR the loop was started for, as the user gave it (number, URL or branch). */
  pr: Schema.String,
  number: optional(Schema.Number),
  url: optional(Schema.String),
  directory: Schema.String,
  status: Status,
  reason: optional(Schema.String),
  rounds: Schema.Number,
  maxRounds: Schema.Number,
  stalls: optional(Schema.Number),
  polls: optional(Schema.Number),
  lastSignature: optional(Schema.String),
  /** Epoch milliseconds; review comments after this instant are new feedback for the model. */
  feedbackSince: Schema.Number,
  boot: Schema.String,
  updatedAt: Schema.Number,
}).annotate({ identifier: "PrLoop.State" })
