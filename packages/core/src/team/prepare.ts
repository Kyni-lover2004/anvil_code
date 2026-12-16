import { ToolFailure } from "@opencode/ai/effect"
import { Effect } from "effect"
import type { Agent } from "../agent.js"
import { Model } from "../model.js"
import type { Config } from "../config.js"
import type { Permission } from "../permission.js"
import type { Session } from "../session.js"
import type { SessionSchema } from "../session/schema.js"
import { SubagentDepth } from "../session/subagent-depth.js"
import * as TeamEngine from "./engine.js"
import { errorMessage } from "./format.js"
import * as Team from "./schema.js"

export type RawWorker = {
  readonly name?: string | undefined
  readonly agent?: string | undefined
  readonly model?: string | undefined
  readonly variant?: string | undefined
}

export interface PrepareDeps {
  readonly sessions: Session.Interface
  readonly agents: Agent.Interface
  readonly models: Model.Interface
  readonly config: Config.Interface
  readonly permission: Permission.Interface
}

export interface PrepareInput {
  readonly mode: "team" | "best_of_n"
  readonly sessionID: SessionSchema.ID
  readonly boot: string
  readonly prompt: string
  readonly workers?: ReadonlyArray<RawWorker> | undefined
  readonly n?: number | undefined
  readonly agent?: string | undefined
  readonly model?: string | undefined
  readonly variant?: string | undefined
  readonly judge?: Team.SubagentInput | undefined
  readonly synthesizer?: Team.SubagentInput | undefined
  readonly concurrency?: number | undefined
  readonly timeoutMs?: number | undefined
  readonly maxRounds?: number | undefined
  readonly permissionBase: Pick<Permission.AssertInput, "sessionID" | "agent" | "source">
}

export interface Prepared {
  readonly request: TeamEngine.RunRequest
  readonly parent: SessionSchema.Info
}

const checkText = (value: string, field: string, max: number) =>
  Effect.gen(function* () {
    if (typeof value !== "string" || value.length === 0)
      return yield* new ToolFailure({ message: `${field} must not be empty.` })
    if (value.trim() !== value)
      return yield* new ToolFailure({ message: `${field} must not have leading or trailing whitespace.` })
    if (Array.from(value).length > max)
      return yield* new ToolFailure({ message: `${field} is limited to ${max} characters.` })
    return value
  })

/**
 * Validates every caller-supplied field, resolves agents/models/variants, enforces subagent depth and permissions,
 * and builds the engine request. Every rejection is a ToolFailure so nothing launches half-configured.
 */
export const prepareRun = (
  deps: PrepareDeps,
  input: PrepareInput,
): Effect.Effect<Prepared, ToolFailure> =>
  Effect.gen(function* () {
    if (input.prompt.trim().length === 0)
      return yield* new ToolFailure({ message: "Team prompt must not be empty." })
    if (Array.from(input.prompt).length > Team.MAX_PROMPT_CHARS)
      return yield* new ToolFailure({
        message: `Team prompt is limited to ${Team.MAX_PROMPT_CHARS} characters.`,
      })

    const parent = yield* deps.sessions.get(input.sessionID).pipe(
      Effect.mapError(
        (error) => new ToolFailure({ message: `Parent session not found: ${input.sessionID}`, error }),
      ),
    )

    let rawWorkers: ReadonlyArray<RawWorker>
    let defaultAgent = "general"
    let defaultModel: string | undefined
    let defaultVariant: string | undefined
    if (input.mode === "team") {
      if (input.workers === undefined || input.workers.length === 0)
        return yield* new ToolFailure({ message: "Team run needs at least one worker." })
      if (input.workers.length > Team.MAX_WORKERS)
        return yield* new ToolFailure({
          message: `Team run supports at most ${Team.MAX_WORKERS} workers.`,
        })
      rawWorkers = input.workers
    } else {
      defaultAgent = input.agent === undefined ? "general" : yield* checkText(input.agent, "Default agent", 128)
      defaultModel = input.model === undefined ? undefined : yield* checkText(input.model, "Default model", 256)
      defaultVariant =
        input.variant === undefined ? undefined : yield* checkText(input.variant, "Default variant", 128)
      if (defaultModel !== undefined && defaultVariant !== undefined && defaultModel.includes("#"))
        return yield* new ToolFailure({
          message: "Default model already includes a variant; omit the variant or the #variant suffix.",
        })
      let n: number
      if (input.workers !== undefined) {
        if (input.workers.length === 0) return yield* new ToolFailure({ message: "workers must not be empty." })
        if (input.n !== undefined && input.n !== input.workers.length)
          return yield* new ToolFailure({
            message: `n (${input.n}) must match the number of workers (${input.workers.length}).`,
          })
        n = input.workers.length
      } else {
        n = input.n ?? Team.DEFAULT_BESTOFN
      }
      if (!Number.isInteger(n) || n < 2 || n > Team.MAX_BESTOFN)
        return yield* new ToolFailure({
          message: `best_of_n needs n between 2 and ${Team.MAX_BESTOFN} candidates.`,
        })
      rawWorkers =
        input.workers === undefined
          ? Array.from({ length: n }, () => ({}))
          : input.workers.map((worker) => ({
              name: worker.name,
              agent: worker.agent ?? defaultAgent,
              model: worker.model ?? defaultModel,
              variant: worker.model !== undefined ? worker.variant : (worker.variant ?? defaultVariant),
            }))
    }

    const workerCount = rawWorkers.length
    const concurrency = input.concurrency ?? Math.min(Team.DEFAULT_CONCURRENCY, workerCount)
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > Team.MAX_CONCURRENCY)
      return yield* new ToolFailure({
        message: `concurrency must be an integer between 1 and ${Team.MAX_CONCURRENCY}.`,
      })
    const timeoutMs = input.timeoutMs ?? Team.DEFAULT_TIMEOUT_MS
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > Team.MAX_TIMEOUT_MS)
      return yield* new ToolFailure({
        message: `timeoutMs must be an integer between 1 and ${Team.MAX_TIMEOUT_MS}.`,
      })
    const maxRounds = input.maxRounds ?? Team.DEFAULT_MAX_ROUNDS
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > Team.MAX_ROUNDS)
      return yield* new ToolFailure({
        message: `maxRounds must be an integer between 1 and ${Team.MAX_ROUNDS}.`,
      })

    const prefix = input.mode === "team" ? "worker" : "candidate"
    const names: string[] = []
    const seen = new Set<string>()
    for (let index = 0; index < rawWorkers.length; index++) {
      const worker = rawWorkers[index]!
      const rawName = worker.name ?? `${prefix}-${index + 1}`
      const name = (yield* checkText(rawName, "Worker name", Team.MAX_NAME_CHARS)).trim()
      if (name.length === 0 || /[\u0000-\u001f\u007f]/.test(name))
        return yield* new ToolFailure({ message: `Worker name "${rawName}" is invalid.` })
      const key = name.toLowerCase()
      if (seen.has(key))
        return yield* new ToolFailure({ message: `Duplicate worker name: "${name}". Names must be unique.` })
      seen.add(key)
      names.push(name)
    }

    const resolvedAgents = new Map<string, Agent.Info>()
    const resolveAgent = (rawAgent: string, label: string): Effect.Effect<Agent.Info, ToolFailure> =>
      Effect.gen(function* () {
        const agentID = yield* checkText(rawAgent, `${label} agent`, 128)
        const cached = resolvedAgents.get(agentID)
        if (cached !== undefined) return cached
        const info = yield* deps.agents
          .resolve(agentID)
          .pipe(
            Effect.mapError(
              (error) => new ToolFailure({ message: `${label}: failed to resolve agent "${agentID}".`, error }),
            ),
          )
        if (info === undefined) return yield* new ToolFailure({ message: `${label}: unknown agent "${agentID}".` })
        if (info.mode === "primary")
          return yield* new ToolFailure({
            message: `${label}: agent "${agentID}" cannot run as a subagent.`,
          })
        resolvedAgents.set(agentID, info)
        return info
      })

    const resolveRef = (label: string, ref: string): Effect.Effect<Model.Ref, ToolFailure> =>
      Model.resolveRef(deps.models, ref).pipe(
        Effect.mapError((error) => new ToolFailure({ message: `${label}: ${error.reason}`, error })),
      )

    const resolveModel = (
      label: string,
      agent: Agent.Info,
      rawModel: string | undefined,
      rawVariant: string | undefined,
    ): Effect.Effect<Model.Ref | undefined, ToolFailure> =>
      Effect.gen(function* () {
        let model: string | undefined
        let variant: string | undefined
        if (rawModel !== undefined) model = yield* checkText(rawModel, `${label} model`, 256)
        if (rawVariant !== undefined) {
          variant = yield* checkText(rawVariant, `${label} variant`, 128)
          if (variant.includes("#"))
            return yield* new ToolFailure({ message: `${label}: variant must not contain "#".` })
        }
        if (model !== undefined) {
          if (variant !== undefined && model.includes("#"))
            return yield* new ToolFailure({
              message: `${label}: set the variant either in model or in the variant field, not both.`,
            })
          return yield* resolveRef(label, variant === undefined ? model : `${model}#${variant}`)
        }
        if (variant !== undefined) {
          const base = agent.model ?? parent.model
          if (base === undefined)
            return yield* new ToolFailure({
              message: `${label}: variant "${variant}" requires a model; set model or configure one on the agent/parent.`,
            })
          return yield* resolveRef(label, `${base.providerID}/${base.id}#${variant}`)
        }
        if (agent.model !== undefined) return agent.model
        if (parent.model !== undefined) {
          if (parent.model.providerID === "openai" && parent.model.variant === "persistent")
            return Model.Ref.make({ providerID: parent.model.providerID, id: parent.model.id })
          return parent.model
        }
        return undefined
      })

    const workers: TeamEngine.WorkerSpec[] = []
    const usedAgents = new Set<string>()
    for (let index = 0; index < rawWorkers.length; index++) {
      const worker = rawWorkers[index]!
      const name = names[index]!
      const agent = yield* resolveAgent(worker.agent ?? "general", `Worker "${name}"`)
      usedAgents.add(agent.id)
      const model = yield* resolveModel(`Worker "${name}"`, agent, worker.model, worker.variant)
      workers.push({
        name,
        agent: agent.id,
        ...(model === undefined ? {} : { model }),
      })
    }

    const prepareAux = (
      label: string,
      spec: Team.SubagentInput | undefined,
    ): Effect.Effect<TeamEngine.AuxSpec | undefined, ToolFailure> =>
      Effect.gen(function* () {
        if (spec === undefined) return undefined
        const agent = yield* resolveAgent(spec.agent ?? "general", label)
        usedAgents.add(agent.id)
        const model = yield* resolveModel(label, agent, spec.model, spec.variant)
        return {
          agent: agent.id,
          ...(model === undefined ? {} : { model }),
        }
      })

    const judge = yield* prepareAux("Judge", input.judge)
    const synthesizer = yield* prepareAux("Synthesizer", input.synthesizer)

    const depth = yield* SubagentDepth.reached(parent, deps.sessions, deps.config).pipe(
      Effect.mapError(
        (error) => new ToolFailure({ message: `Parent session not found: ${input.sessionID}`, error }),
      ),
    )
    if (depth !== undefined)
      return yield* new ToolFailure({
        message: `Subagent depth limit reached (${depth}). Increase "experimental.subagent_depth" to allow nested subagents.`,
      })

    for (const agentID of usedAgents)
      yield* deps.permission
        .assert({
          action: "subagent",
          resources: [agentID],
          save: [agentID],
          ...input.permissionBase,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new ToolFailure({
                message: `Team run denied for agent ${agentID}: ${errorMessage(error)}`,
                error,
              }),
          ),
        )

    return {
      parent,
      request: {
        id: `team_${crypto.randomUUID()}`,
        mode: input.mode,
        sessionID: input.sessionID,
        prompt: input.prompt,
        boot: input.boot,
        workers,
        ...(judge === undefined ? {} : { judge }),
        ...(synthesizer === undefined ? {} : { synthesizer }),
        concurrency,
        timeoutMs,
        maxRounds,
      },
    }
  })
