export * as ModelRouting from "./model-routing.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { ConfigRouting } from "@opencode/schema/config/routing"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Context, Effect, Layer } from "effect"
import { Agent } from "./agent.js"
import { Bus } from "./bus.js"
import { Config } from "./config.js"
import { Location } from "./location.js"
import { Model } from "./model.js"
import { SessionEvent } from "./session/event.js"
import type { SessionSchema } from "./session/schema.js"

export type Role = ConfigRouting.Role
export type Selection = ConfigRouting.Selection

export const DEFAULT_AFTER_FAILURES = 1
export const DEFAULT_MAX_ATTEMPTS = 2

const PLAN_AGENT = Agent.ID.make("plan")

/** Which role a request belongs to. Auxiliary requests stay unrouted unless a caller names a role. */
export function roleFor(input: {
  readonly kind: SessionRequestKind
  readonly agent: Agent.ID
  readonly role?: Role
}): Role | undefined {
  if (input.role !== undefined) return input.role
  if (input.kind === "primary") return input.agent === PLAN_AGENT ? "planner" : "worker"
  if (input.kind === "generate") return "worker"
  return undefined
}

export interface EscalationState {
  readonly failures: number
  readonly escalatedAttempts: number
}

export const escalationInitial: EscalationState = { failures: 0, escalatedAttempts: 0 }

export const recordFailure = (state: EscalationState): EscalationState => ({
  ...state,
  failures: state.failures + 1,
})

export const recordSuccess = (): EscalationState => escalationInitial

export function escalationPolicy(escalation: ConfigRouting.Escalation | undefined) {
  const enabled = escalation !== undefined && escalation.enabled !== false
  return {
    enabled,
    afterFailures: escalation?.afterFailures ?? DEFAULT_AFTER_FAILURES,
    maxAttempts: escalation?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  }
}

export const escalationActive = (
  state: EscalationState,
  escalation: ConfigRouting.Escalation | undefined,
): boolean => {
  const policy = escalationPolicy(escalation)
  return policy.enabled && state.failures >= policy.afterFailures && state.escalatedAttempts < policy.maxAttempts
}

/** Decision exposed on a resolved model when role routing is configured. */
export interface RoutingInfo {
  readonly role: Role
  readonly source: "configured" | "auto" | "escalated" | "fallback"
  readonly model: Model.Ref
  /** Escalation attempt number (1-based); 0 when the route is not escalated. */
  readonly attempt: number
  /** Maximum escalated attempts allowed per failure streak; 0 when escalation is disabled. */
  readonly maxAttempts: number
  readonly reason?: string
}

export interface Target {
  readonly info: Model.Info
  readonly variant?: Model.VariantID
  readonly source: "configured" | "auto" | "escalated"
  readonly attempt: number
  readonly reason?: string
}

export interface Evaluation {
  readonly role: Role
  readonly maxAttempts: number
  readonly target?: Target
  readonly reason?: string
}

export interface EvaluateInput {
  readonly role: Role
  readonly routing: ConfigRouting.Info | undefined
  readonly available: readonly Model.Info[]
  readonly state?: EscalationState
}

const price = (model: Model.Info) => {
  const cost = model.cost[0]
  if (cost === undefined) return { input: 0, output: 0, blended: 0 }
  const input = Number(cost.input)
  const output = Number(cost.output)
  return { input, output, blended: input + output }
}

const STRATEGY_WEIGHTS = {
  economy: { cost: 0.8, context: 0.1, output: 0, recency: 0.1 },
  balanced: { cost: 0.35, context: 0.4, output: 0.15, recency: 0.1 },
  quality: { cost: 0, context: 0.5, output: 0.25, recency: 0.25 },
} as const

/**
 * Deterministic automatic model selection. Candidates are available, enabled, non-deprecated text models that satisfy
 * the policy filters; ties break on price, context, release date, provider and model ID.
 */
export function selectAuto(
  policy: ConfigRouting.Auto | undefined,
  available: readonly Model.Info[],
): Model.Info | undefined {
  const strategy = policy?.strategy ?? "balanced"
  const requireTools = policy?.capabilities?.includes("tools") ?? false
  const candidates = available.filter((model) => {
    if (!model.enabled || model.status === "deprecated") return false
    if (!Model.supportsText(model)) return false
    if (requireTools && !model.capabilities.tools) return false
    if (policy?.minContext !== undefined && model.limit.context < policy.minContext) return false
    if (policy?.maxCost !== undefined && price(model).output > policy.maxCost) return false
    return true
  })
  if (candidates.length === 0) return undefined

  const released = candidates.map((model) => model.time.released)
  const earliest = Math.min(...released)
  const latest = Math.max(...released)
  const weights = STRATEGY_WEIGHTS[strategy]

  const metrics = new Map<Model.Info, { blended: number; score: number }>()
  for (const model of candidates) {
    const cost = price(model)
    const costScore = 1 / (1 + cost.blended)
    const contextScore = Math.min(1, Math.log2(model.limit.context + 1) / 20)
    const outputScore = Math.min(1, Math.log2(model.limit.output + 1) / 16)
    const recencyScore = latest > earliest ? (model.time.released - earliest) / (latest - earliest) : 0.5
    const score =
      weights.cost * costScore +
      weights.context * contextScore +
      weights.output * outputScore +
      weights.recency * recencyScore
    metrics.set(model, { blended: cost.blended, score })
  }

  return [...candidates].sort((a, b) => {
    const left = metrics.get(a)!
    const right = metrics.get(b)!
    if (right.score !== left.score) return right.score - left.score
    if (left.blended !== right.blended) return left.blended - right.blended
    if (a.limit.context !== b.limit.context) return b.limit.context - a.limit.context
    if (a.time.released !== b.time.released) return b.time.released - a.time.released
    if (a.providerID !== b.providerID) return a.providerID < b.providerID ? -1 : 1
    if (a.id !== b.id) return a.id < b.id ? -1 : 1
    return 0
  })[0]
}

function resolveSelection(
  selection: Selection,
  routing: ConfigRouting.Info,
  available: readonly Model.Info[],
): { readonly info: Model.Info; readonly variant?: Model.VariantID } | undefined {
  if (selection === "auto") {
    const info = selectAuto(routing.auto, available)
    return info === undefined ? undefined : { info }
  }
  const info = available.find((model) => model.providerID === selection.providerID && model.id === selection.model)
  if (info === undefined) return undefined
  if (selection.variant !== undefined && !info.variants.some((variant) => variant.id === selection.variant))
    return undefined
  return selection.variant === undefined ? { info } : { info, variant: selection.variant }
}

function normalTarget(role: Role, routing: ConfigRouting.Info, available: readonly Model.Info[]): Target | undefined {
  const selection = routing[role]
  if (selection === undefined) return undefined
  const resolved = resolveSelection(selection, routing, available)
  if (resolved === undefined) return undefined
  return {
    info: resolved.info,
    ...(resolved.variant === undefined ? {} : { variant: resolved.variant }),
    source: selection === "auto" ? "auto" : "configured",
    attempt: 0,
  }
}

/** Pure role and escalation evaluation; undefined when no routing config exists. */
export function evaluate(input: EvaluateInput): Evaluation | undefined {
  const { role, routing, available } = input
  if (routing === undefined) return undefined
  const escalation = routing.escalation
  const policy = escalationPolicy(escalation)
  const maxAttempts = policy.enabled ? policy.maxAttempts : 0
  const state = input.state ?? escalationInitial

  if (escalationActive(state, escalation)) {
    const selection = escalation?.[role] ?? "auto"
    const escalatedRouting =
      selection === "auto" ? { ...routing, auto: { ...routing.auto, strategy: "quality" as const } } : routing
    const resolved = resolveSelection(selection, escalatedRouting, available)
    if (resolved !== undefined) {
      const attempt = state.escalatedAttempts + 1
      return {
        role,
        maxAttempts,
        target: {
          info: resolved.info,
          ...(resolved.variant === undefined ? {} : { variant: resolved.variant }),
          source: "escalated",
          attempt,
          reason: `escalated after ${state.failures} failure${state.failures === 1 ? "" : "s"} (attempt ${attempt}/${policy.maxAttempts})`,
        },
      }
    }
    const fallback = normalTarget(role, routing, available)
    return fallback === undefined
      ? { role, maxAttempts, reason: "escalation target and role route are unavailable" }
      : { role, maxAttempts, target: fallback, reason: "escalation target unavailable; using role route" }
  }

  const target = normalTarget(role, routing, available)
  if (target !== undefined) return { role, maxAttempts, target }
  return {
    role,
    maxAttempts,
    reason: routing[role] === undefined ? `no ${role} route configured` : `${role} route is unavailable`,
  }
}

export interface RouteRequest {
  readonly kind: SessionRequestKind
  readonly agent: Agent.ID
  readonly role?: Role
}

export interface RoutingPlan {
  readonly role: Role
  readonly maxAttempts: number
  readonly target?: {
    readonly ref: Model.Ref
    readonly variant?: Model.VariantID
    readonly source: "configured" | "auto" | "escalated"
    readonly attempt: number
    readonly reason?: string
  }
  readonly reason?: string
}

export interface Interface {
  readonly route: (input: {
    readonly session: SessionSchema.Info
    readonly request: RouteRequest
  }) => Effect.Effect<RoutingPlan | undefined>
  readonly recordFailure: (sessionID: SessionSchema.ID, role: Role) => Effect.Effect<void>
  readonly recordSuccess: (sessionID: SessionSchema.ID, role: Role) => Effect.Effect<void>
  readonly state: (sessionID: SessionSchema.ID, role: Role) => Effect.Effect<EscalationState>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelRouting") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const models = yield* Model.Service
    const bus = yield* Bus.Service
    const location = yield* Location.Service
    const states = new Map<string, EscalationState>()
    const key = (sessionID: SessionSchema.ID, role: Role) => `${sessionID}:${role}`

    const readState = (sessionID: SessionSchema.ID, role: Role) =>
      states.get(key(sessionID, role)) ?? escalationInitial
    const fail = (sessionID: SessionSchema.ID, role: Role) => {
      states.set(key(sessionID, role), recordFailure(readState(sessionID, role)))
    }
    const succeed = (sessionID: SessionSchema.ID, role: Role) => {
      states.delete(key(sessionID, role))
    }

    const route = Effect.fn("ModelRouting.route")(function* (input: {
      readonly session: SessionSchema.Info
      readonly request: RouteRequest
    }) {
      const role = roleFor(input.request)
      if (role === undefined) return undefined
      const entries = yield* config.entries()
      const routing = Config.latest(entries, "routing")
      if (routing === undefined) return undefined
      const available = yield* models.available()
      const current = readState(input.session.id, role)
      const evaluation = evaluate({ role, routing, available, state: current })
      if (evaluation === undefined) return undefined
      if (evaluation.target?.source === "escalated") {
        states.set(key(input.session.id, role), {
          ...current,
          escalatedAttempts: current.escalatedAttempts + 1,
        })
      }
      const target = evaluation.target
      const planTarget =
        target === undefined
          ? undefined
          : {
              ref: Model.Ref.make({
                providerID: target.info.providerID,
                id: target.info.id,
                ...(target.variant === undefined ? {} : { variant: target.variant }),
              }),
              ...(target.variant === undefined ? {} : { variant: target.variant }),
              source: target.source,
              attempt: target.attempt,
              ...(target.reason === undefined ? {} : { reason: target.reason }),
            }
      return {
        role,
        maxAttempts: evaluation.maxAttempts,
        ...(planTarget === undefined ? {} : { target: planTarget }),
        ...(evaluation.reason === undefined ? {} : { reason: evaluation.reason }),
      }
    })

    const listener: Bus.Subscriber = (event) => {
      if (event.location) {
        const ref = event.location
        if (ref.directory !== location.directory || ref.workspaceID !== location.workspaceID) return Effect.void
      }
      const { sessionID } = event.data as { readonly sessionID?: SessionSchema.ID }
      if (sessionID === undefined) return Effect.void
      if (event.type === SessionEvent.Execution.Failed.type) {
        fail(sessionID, "planner")
        fail(sessionID, "worker")
      } else if (event.type === SessionEvent.Execution.Succeeded.type) {
        succeed(sessionID, "planner")
        succeed(sessionID, "worker")
      }
      return Effect.void
    }
    const unsubscribe = yield* bus.listen(listener)
    yield* Effect.addFinalizer(() => unsubscribe)

    return Service.of({
      route,
      recordFailure: (sessionID, role) =>
        Effect.sync(() => {
          fail(sessionID, role)
        }),
      recordSuccess: (sessionID, role) =>
        Effect.sync(() => {
          succeed(sessionID, role)
        }),
      state: (sessionID, role) => Effect.sync(() => readState(sessionID, role)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Config.node, Location.node, Model.node],
})
