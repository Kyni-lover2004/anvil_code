export * as WorkflowEngine from "./engine.js"

import { Workflow } from "@opencode/schema/workflow"
import { SessionID } from "@opencode/schema/session-id"
import { Cause, Clock, DateTime, Duration, Effect, Exit, Fiber, Option, Schema, SynchronizedRef } from "effect"

export class ActionError extends Schema.TaggedError<ActionError>()("Workflow.ActionError", {
  message: Schema.String,
}) {}

export interface ActionContext {
  readonly step: Workflow.Step
  readonly render: (template: string) => string
  readonly onSession: (sessionID: string) => Effect.Effect<void>
}

export interface Ports {
  readonly persist: (state: Workflow.RunInfo) => Effect.Effect<void>
  readonly runPrompt: (input: ActionContext & { readonly action: Workflow.PromptAction }) => Effect.Effect<string, ActionError>
  readonly runShell: (input: ActionContext & { readonly action: Workflow.ShellAction }) => Effect.Effect<string, ActionError>
  readonly runCode: (input: ActionContext & { readonly action: Workflow.CodeAction }) => Effect.Effect<string, ActionError>
}

const TERMINAL = new Set<Workflow.StepStatus>(["succeeded", "failed", "skipped", "cancelled"])

const now = () => Effect.map(Clock.currentTimeMillis, (ms) => DateTime.makeUnsafe(ms))

const clip = (text: string) => {
  if (Buffer.byteLength(text) <= Workflow.MAX_OUTPUT_BYTES) return text
  const { read } = new TextEncoder().encodeInto(
    text,
    new Uint8Array(Workflow.MAX_OUTPUT_BYTES - Buffer.byteLength("\n… [output truncated]")),
  )
  return text.slice(0, read) + "\n… [output truncated]"
}

/** Expands template expressions inside every string of a JSON value. */
export function renderJson(value: Schema.Json | undefined, render: (template: string) => string): Schema.Json | undefined {
  if (value === undefined) return undefined
  const walk = (item: Schema.Json): Schema.Json => {
    if (typeof item === "string") return render(item)
    if (Array.isArray(item)) return item.map(walk)
    if (item !== null && typeof item === "object") {
      const out: Record<string, Schema.Json> = {}
      for (const [key, child] of Object.entries(item)) out[key] = walk(child as Schema.Json)
      return out
    }
    return item
  }
  return walk(value)
}

const resultsOf = (state: Workflow.RunInfo): Workflow.StepResults =>
  new Map(state.steps.map((step) => [step.id, { status: step.status, output: step.output }]))

const delayFor = (retry: Workflow.Retry | undefined, attempt: number) => {
  if (retry?.delay === undefined) return 0
  const base = Option.getOrUndefined(Workflow.durationMillis(retry.delay)) ?? 0
  if (retry.backoff === "exponential") return base * 2 ** Math.max(0, attempt - 1)
  return base
}

/**
 * Runs a validated workflow plan. Cancellation interrupts every in-flight action; plan timeout marks the run failed.
 * Every transition is persisted through `ports.persist` before the next one starts.
 */
export const run = Effect.fn("Workflow.run")(function* (
  plan: Workflow.Plan,
  initial: Workflow.RunInfo,
  args: Schema.Json | undefined,
  cancel: Effect.Effect<void>,
  ports: Ports,
) {
  const stateRef = yield* SynchronizedRef.make(initial)

  const persist = (state: Workflow.RunInfo) =>
    ports.persist(state).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to persist workflow run", { run: state.id, cause })),
    )

  const mutate = (update: (current: Workflow.RunInfo) => Workflow.RunInfo): Effect.Effect<Workflow.RunInfo> =>
    SynchronizedRef.modifyEffect(stateRef, (current) =>
      Effect.gen(function* () {
        const next = update(current)
        yield* persist(next)
        return [next, next] as const
      }),
    )

  const updateStep = (
    id: Workflow.StepID,
    update: (step: Workflow.StepRun, state: Workflow.RunInfo, at: DateTime.Utc) => Workflow.StepRun,
  ): Effect.Effect<Workflow.RunInfo> =>
    Effect.gen(function* () {
      const at = yield* now()
      return yield* mutate((current) => ({
        ...current,
        steps: current.steps.map((step) => (step.id === id ? update(step, current, at) : step)),
      }))
    })

  const attempt = (step: Workflow.Step, number: number): Effect.Effect<string, ActionError> =>
    Effect.gen(function* () {
      const current = yield* SynchronizedRef.get(stateRef)
      const render = (template: string) =>
        Workflow.renderTemplate(template, { ...(args === undefined ? {} : { args }), steps: resultsOf(current) })
      const context: ActionContext = {
        step,
        render,
        onSession: (sessionID) =>
          updateStep(step.id, (run) => ({ ...run, sessionID: Schema.decodeUnknownSync(SessionID)(sessionID) })).pipe(Effect.asVoid),
      }
      const action = step.action
      const execute =
        action.type === "prompt"
          ? ports.runPrompt({ ...context, action })
          : action.type === "shell"
            ? ports.runShell({ ...context, action: { ...action, command: render(action.command) } })
            : ports.runCode({ ...context, action: { ...action, code: render(action.code), ...(action.args === undefined ? {} : { args: renderJson(action.args, render) }) } })
      const timeoutMs = step.timeout === undefined ? undefined : Option.getOrUndefined(Workflow.durationMillis(step.timeout))
      if (timeoutMs === undefined) return yield* execute
      const outcome = yield* Effect.timeoutOption(execute, Duration.millis(timeoutMs))
      if (Option.isNone(outcome)) return yield* new ActionError({ message: `Step timed out after ${step.timeout}` })
      return outcome.value
    })

  const runStep = (step: Workflow.Step): Effect.Effect<void> =>
    Effect.gen(function* () {
      const startedAt = yield* now()
      yield* updateStep(step.id, (run) => ({ ...run, status: "running", attempts: run.attempts, time: { ...run.time, started: startedAt, finished: undefined }, error: undefined }))
      const state = yield* SynchronizedRef.get(stateRef)
      if (step.when !== undefined && !Workflow.evaluateCondition(step.when, resultsOf(state))) {
        yield* updateStep(step.id, (run, _state, at) => ({
          ...run,
          status: "skipped",
          error: "Condition was false",
          time: { ...run.time, finished: at },
        }))
        return
      }
      const maxAttempts = step.retries?.attempts ?? 1
      for (let number = 1; number <= maxAttempts; number++) {
        yield* updateStep(step.id, (run) => ({ ...run, status: "running", attempts: number, error: undefined }))
        const outcome = yield* Effect.result(attempt(step, number))
        if (outcome._tag === "Success") {
          const output = clip(outcome.success)
          yield* updateStep(step.id, (run, _state, at) => ({
            ...run,
            status: "succeeded",
            output,
            error: undefined,
            time: { ...run.time, finished: at },
          }))
          return
        }
        if (number < maxAttempts) {
          const delay = delayFor(step.retries, number)
          if (delay > 0) yield* Effect.sleep(Duration.millis(delay))
          continue
        }
        yield* updateStep(step.id, (run, _state, at) => ({
          ...run,
          status: "failed",
          error: outcome.failure.message,
          time: { ...run.time, finished: at },
        }))
      }
    })

  const orchestrate = Effect.gen(function* () {
    const startedAt = yield* now()
    yield* mutate((current) => ({ ...current, status: "running", time: { ...current.time, started: startedAt } }))
    while (true) {
      const current = yield* SynchronizedRef.get(stateRef)
      const steps = new Map(current.steps.map((step) => [step.id, step]))
      const ready: Workflow.Step[] = []
      for (const id of plan.order) {
        const run = steps.get(id)!
        if (run.status !== "pending") continue
        const deps = plan.dependencies.get(id) ?? new Set<Workflow.StepID>()
        if (![...deps].every((dep) => TERMINAL.has(steps.get(dep)!.status))) continue
        const failed = [...deps].find((dep) => {
          const status = steps.get(dep)!.status
          return (status === "failed" || status === "cancelled") && plan.steps.get(id)!.continueOnError !== true
        })
        if (failed !== undefined) {
          const at = yield* now()
          const reason = `Dependency "${failed}" ${steps.get(failed)!.status}`
          yield* updateStep(id, (step) => ({ ...step, status: "skipped", error: reason, time: { ...step.time, finished: at } }))
          continue
        }
        ready.push(plan.steps.get(id)!)
      }
      if (ready.length === 0) break
      yield* Effect.forEach(ready.slice(0, plan.maxConcurrency), (step) => runStep(step), {
        concurrency: plan.maxConcurrency,
        discard: true,
      })
    }
    const finishedAt = yield* now()
    return yield* mutate((state) => {
      const failedStep = state.steps.find((step) => step.status === "failed")
      const status: Workflow.RunStatus = failedStep === undefined ? "succeeded" : "failed"
      return {
        ...state,
        status,
        ...(failedStep === undefined
          ? { error: undefined }
          : { error: `Step "${failedStep.id}" failed: ${failedStep.error ?? "unknown error"}` }),
        time: { ...state.time, finished: finishedAt },
      }
    })
  })

  const failRun = (exit: Exit.Exit<Workflow.RunInfo, never>, message: string): Effect.Effect<Workflow.RunInfo> =>
    Effect.gen(function* () {
      const finishedAt = yield* now()
      const reason = Exit.isFailure(exit) ? `${message}: ${Cause.pretty(exit.cause)}` : message
      return yield* mutate((state) => ({
        ...state,
        status: "failed",
        error: reason,
        steps: state.steps.map((step) =>
          step.status === "pending" || step.status === "running"
            ? { ...step, status: "failed" as const, error: reason, time: { ...step.time, finished: finishedAt } }
            : step,
        ),
        time: { ...state.time, finished: finishedAt },
      }))
    })

  const stop: Effect.Effect<"cancel" | "timeout"> =
    plan.timeoutMs === undefined
      ? Effect.as(cancel, "cancel" as const)
      : Effect.race(Effect.as(cancel, "cancel" as const), Effect.as(Effect.sleep(Duration.millis(plan.timeoutMs)), "timeout" as const))

  const runFiber = yield* Effect.forkChild(orchestrate)
  const stopFiber = yield* Effect.forkChild(stop)
  const winner = yield* Effect.raceFirst(
    Fiber.await(runFiber).pipe(Effect.map((exit) => ({ type: "run" as const, exit }))),
    Fiber.await(stopFiber).pipe(Effect.map((exit) => ({ type: "stop" as const, exit }))),
  )

  if (winner.type === "run") {
    yield* Fiber.interrupt(stopFiber).pipe(Effect.ignore)
    if (Exit.isSuccess(winner.exit)) return winner.exit.value
    return yield* failRun(winner.exit, "Workflow failed")
  }

  yield* Fiber.interrupt(runFiber)
  const interrupted = yield* Fiber.await(runFiber)
  if (Exit.isSuccess(interrupted)) return interrupted.value
  const finishedAt = yield* now()
  const timedOut = Exit.isSuccess(winner.exit) && winner.exit.value === "timeout"
  const reason = timedOut ? `Workflow timed out after ${plan.timeout ?? "the plan timeout"}` : "Cancelled."
  return yield* mutate((state) => ({
    ...state,
    status: timedOut ? ("failed" as const) : ("cancelled" as const),
    error: reason,
    steps: state.steps.map((step) =>
      step.status === "pending" || step.status === "running"
        ? {
            ...step,
            status: timedOut ? ("failed" as const) : ("cancelled" as const),
            error: reason,
            time: { ...step.time, finished: finishedAt },
          }
        : step,
    ),
    time: { ...state.time, finished: finishedAt },
  }))
})
