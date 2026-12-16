export * as ConfigRouting from "./routing.js"

import { Schema } from "effect"
import { optional } from "../schema.js"
import { ConfigModel } from "./model.js"

export const Role = Schema.Literals(["planner", "worker", "critic", "advisor"]).annotate({
  identifier: "Config.RoutingRole",
})
export type Role = typeof Role.Type

/** Explicit model selection or "auto" for policy-driven selection from the available catalog. */
export const Selection = Schema.Union([Schema.Literal("auto"), ConfigModel.Selection]).annotate({
  identifier: "Config.RoutingSelection",
})
export type Selection = typeof Selection.Type

export const AutoStrategy = Schema.Literals(["balanced", "economy", "quality"]).annotate({
  identifier: "Config.RoutingAutoStrategy",
})
export type AutoStrategy = typeof AutoStrategy.Type

export const Auto = Schema.Struct({
  strategy: AutoStrategy.pipe(optional).annotate({
    description: "Ranking strategy for automatic model selection (default: balanced)",
  }),
  capabilities: Schema.Array(Schema.Literal("tools")).pipe(optional).annotate({
    description: 'Required model capabilities for automatic selection, for example ["tools"]',
  }),
  maxCost: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)).pipe(optional).annotate({
    description: "Maximum output price in USD per million tokens for automatic selection",
  }),
  minContext: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(optional).annotate({
    description: "Minimum context window in tokens for automatic selection",
  }),
}).annotate({ identifier: "Config.RoutingAuto" })
export type Auto = typeof Auto.Type

export const Escalation = Schema.Struct({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description: "Escalate a role to its escalation target after repeated failures (default: true when set)",
  }),
  afterFailures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(optional).annotate({
    description: "Consecutive failures before the role escalates (default: 1)",
  }),
  maxAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(optional).annotate({
    description: "Maximum attempts served by the escalated model per consecutive failure streak (default: 2)",
  }),
  planner: Selection.pipe(optional).annotate({
    description: "Model used for planner escalation; defaults to automatic quality selection",
  }),
  worker: Selection.pipe(optional).annotate({
    description: "Model used for worker escalation; defaults to automatic quality selection",
  }),
  critic: Selection.pipe(optional).annotate({
    description: "Model used for critic escalation; defaults to automatic quality selection",
  }),
  advisor: Selection.pipe(optional).annotate({
    description: "Model used for advisor escalation; defaults to automatic quality selection",
  }),
}).annotate({ identifier: "Config.RoutingEscalation" })
export type Escalation = typeof Escalation.Type

export const Info = Schema.Struct({
  planner: Selection.pipe(optional).annotate({
    description: "Model for planning requests (the plan agent); falls back to the session or agent model",
  }),
  worker: Selection.pipe(optional).annotate({
    description: "Model for primary worker steps and subagents; falls back to the session or agent model",
  }),
  critic: Selection.pipe(optional).annotate({
    description: "Model for verification and review requests such as the goal judge; falls back to the session or agent model",
  }),
  advisor: Selection.pipe(optional).annotate({
    description: "Model for consultative helper requests such as Code Mode llm(); falls back to the session or agent model",
  }),
  auto: Auto.pipe(optional).annotate({
    description: "Policy for roles set to auto",
  }),
  escalation: Escalation.pipe(optional).annotate({
    description: "Bounded escalation to a stronger model after failed verification or repeated failures",
  }),
}).annotate({ identifier: "Config.Routing" })
export type Info = typeof Info.Type
