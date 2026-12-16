import type { Model } from "@opencode/schema/model"
import { optional } from "@opencode/schema/schema"
import { Cause, Clock, Duration, Effect, Exit, Fiber, Option, Result, Schema, SynchronizedRef } from "effect"
import type { RunState, RunSummary, StatusOutput, WorkerResult } from "./schema.js"
import { RunID } from "./schema.js"

export class SubagentError extends Schema.TaggedError<SubagentError>()("Team.SubagentError", {
  message: Schema.String,
}) {}

export type AuxKind = "judge" | "synthesizer"
export type CallKind = "worker" | AuxKind

export interface WorkerSpec {
  readonly name: string
  readonly agent: string
  readonly model?: Model.Ref
}

export interface AuxSpec {
  readonly agent: string
  readonly model?: Model.Ref
}

export interface RunRequest {
  readonly id: string
  readonly mode: "team" | "best_of_n"
  readonly sessionID: string
  readonly prompt: string
  readonly boot: string
  readonly workers: ReadonlyArray<WorkerSpec>
  readonly judge?: AuxSpec
  readonly synthesizer?: AuxSpec
  readonly concurrency: number
  readonly timeoutMs: number
  readonly maxRounds: number
}

export interface SubagentRunInput {
  readonly runID: string
  readonly kind: CallKind
  readonly name: string
  readonly agent: string
  readonly model?: Model.Ref
  readonly prompt: string
  readonly round: number
  readonly timeoutMs: number
  readonly onSession: (sessionID: string) => Effect.Effect<void>
}

export interface Ports {
  readonly persist: (state: RunState) => Effect.Effect<void>
  readonly stopSession: (sessionID: string) => Effect.Effect<void>
  readonly runSubagent: (input: SubagentRunInput) => Effect.Effect<string, SubagentError>
}

export const formatModel = (ref: Model.Ref | undefined): string | undefined =>
  ref === undefined ? undefined : `${ref.providerID}/${ref.id}${ref.variant === undefined ? "" : `#${ref.variant}`}`

export function initialState(request: RunRequest, now: number): RunState {
  return {
    id: RunID.make(request.id),
    mode: request.mode,
    sessionID: request.sessionID,
    prompt: request.prompt,
    status: "running",
    boot: request.boot,
    createdAt: now,
    updatedAt: now,
    config: {
      concurrency: request.concurrency,
      timeoutMs: request.timeoutMs,
      maxRounds: request.maxRounds,
    },
    workers: request.workers.map((worker) => ({
      name: worker.name,
      agent: worker.agent,
      ...(formatModel(worker.model) === undefined ? {} : { model: formatModel(worker.model) }),
      status: "queued",
      rounds: 0,
    })),
    ...(request.judge === undefined
      ? {}
      : {
          judge: {
            status: "pending" as const,
            agent: request.judge.agent,
            ...(formatModel(request.judge.model) === undefined ? {} : { model: formatModel(request.judge.model) }),
          },
        }),
    ...(request.synthesizer === undefined
      ? {}
      : {
          synthesizer: {
            status: "pending" as const,
            agent: request.synthesizer.agent,
            ...(formatModel(request.synthesizer.model) === undefined
              ? {}
              : { model: formatModel(request.synthesizer.model) }),
          },
        }),
  }
}

type AttemptOutcome =
  | { readonly status: "completed"; readonly output: string }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "timed_out"; readonly error: string }

type WorkerSnapshot = WorkerResult & { readonly output: string }

const runCall = (ports: Ports, input: SubagentRunInput): Effect.Effect<AttemptOutcome> =>
  Effect.gen(function* () {
    const settled = yield* Effect.result(
      ports.runSubagent(input).pipe(
        Effect.timeoutOption(Duration.millis(input.timeoutMs)),
        Effect.map((option): AttemptOutcome =>
          Option.isNone(option)
            ? { status: "timed_out", error: `Timed out after ${input.timeoutMs}ms.` }
            : { status: "completed", output: option.value },
        ),
      ),
    )
    if (Result.isFailure(settled)) return { status: "failed", error: settled.failure.message }
    return settled.success
  })

const Verdict = Schema.Struct({
  winner: Schema.String,
  reason: optional(Schema.String),
})
const decodeVerdict = Schema.decodeUnknownOption(Schema.fromJsonString(Verdict))

/** Judges sometimes wrap JSON in a code fence or add a sentence around it. */
export function parseJudgeVerdict(text: string) {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start === -1 || end < start) return undefined
  return Option.getOrUndefined(decodeVerdict(text.slice(start, end + 1)))
}

function escapeTag(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function candidatesBlock(candidates: ReadonlyArray<WorkerSnapshot>) {
  return candidates
    .map((candidate) => `<candidate name="${escapeTag(candidate.name)}">\n${candidate.output}\n</candidate>`)
    .join("\n\n")
}

export function judgePrompt(prompt: string, candidates: ReadonlyArray<WorkerSnapshot>) {
  return [
    "You are the judge for a best-of-N team run. Choose the single best candidate for the task.",
    "Compare the candidates on correctness, completeness, and usefulness for the task. Judge the work, not the style of the report.",
    "",
    "<task>",
    prompt,
    "</task>",
    "",
    "Candidates:",
    candidatesBlock(candidates),
    "",
    'Reply with JSON only, no other text: {"winner":"<candidate name>","reason":"<short reason>"}',
  ].join("\n")
}

export function synthesizerPrompt(
  prompt: string,
  candidates: ReadonlyArray<WorkerSnapshot>,
  selected: { readonly worker: string; readonly reason: string } | undefined,
) {
  return [
    "You are the synthesizer for a team run. Merge the successful candidate answers into one accurate, complete final answer for the task.",
    "Resolve disagreements using your own judgment and keep important details from every candidate. Return only the final answer.",
    "",
    "<task>",
    prompt,
    "</task>",
    "",
    ...(selected === undefined
      ? []
      : [`Selected candidate: ${escapeTag(selected.worker)} — ${selected.reason}`, ""]),
    "Candidate outputs:",
    candidatesBlock(candidates),
  ].join("\n")
}

function findCandidate(candidates: ReadonlyArray<WorkerSnapshot>, name: string) {
  const wanted = name.trim()
  return (
    candidates.find((candidate) => candidate.name === wanted) ??
    candidates.find((candidate) => candidate.name.toLowerCase() === wanted.toLowerCase())
  )
}

export function collectSessionIDs(state: RunState): ReadonlyArray<string> {
  const ids: string[] = []
  for (const worker of state.workers) if (worker.sessionID !== undefined) ids.push(worker.sessionID)
  if (state.judge?.sessionID !== undefined) ids.push(state.judge.sessionID)
  if (state.synthesizer?.sessionID !== undefined) ids.push(state.synthesizer.sessionID)
  return [...new Set(ids)]
}

function clip(text: string, max: number) {
  const chars = Array.from(text.replace(/\s+/g, " ").trim())
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`
}

export function summarize(state: RunState): RunSummary {
  return {
    id: state.id,
    mode: state.mode,
    prompt: clip(state.prompt, 160),
    status: state.status,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    ...(state.completedAt === undefined ? {} : { completedAt: state.completedAt }),
    workers: state.workers.map((worker) => ({ name: worker.name, status: worker.status })),
    ...(state.selected === undefined ? {} : { selected: state.selected }),
    ...(state.result === undefined ? {} : { result: state.result }),
    ...(state.error === undefined ? {} : { error: state.error }),
  }
}

export const statusOutput = (runs: ReadonlyArray<RunState>, run?: RunState): StatusOutput => ({
  runs: runs.map(summarize),
  ...(run === undefined ? {} : { run }),
})

/**
 * Runs one team: bounded waves of workers, optional judge selection, and optional synthesis.
 * Cancellation interrupts the running wave, stops every known child session, and preserves completed work.
 */
export const run = Effect.fn("Team.run")(function* (
  request: RunRequest,
  initial: RunState,
  cancel: Effect.Effect<void>,
  ports: Ports,
) {
  const stateRef = yield* SynchronizedRef.make(initial)

  const mutate = (
    update: (current: RunState, now: number) => RunState,
  ): Effect.Effect<RunState> =>
    SynchronizedRef.modifyEffect(stateRef, (current) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const next = { ...update(current, now), updatedAt: now }
        yield* ports.persist(next)
        return [next, next] as const
      }),
    )

  const updateWorker = (
    index: number,
    update: (worker: WorkerResult, now: number) => WorkerResult,
  ): Effect.Effect<RunState> =>
    mutate((current, now) => ({
      ...current,
      workers: current.workers.map((worker, at) => (at === index ? update(worker, now) : worker)),
    }))

  const workerAttempt = (index: number, round: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      const worker = request.workers[index]!
      yield* updateWorker(index, (current, now) => ({
        ...current,
        status: "running",
        rounds: current.rounds + 1,
        startedAt: now,
        completedAt: undefined,
        sessionID: undefined,
        output: undefined,
        error: undefined,
      }))
      const outcome = yield* runCall(ports, {
        runID: request.id,
        kind: "worker",
        name: worker.name,
        agent: worker.agent,
        ...(worker.model === undefined ? {} : { model: worker.model }),
        prompt: request.prompt,
        round,
        timeoutMs: request.timeoutMs,
        onSession: (sessionID) =>
          updateWorker(index, (current) => ({ ...current, sessionID })).pipe(Effect.asVoid),
      })
      yield* updateWorker(index, (current, now) => {
        if (outcome.status === "completed")
          return { ...current, status: "completed", output: outcome.output, error: undefined, completedAt: now }
        if (outcome.status === "timed_out")
          return { ...current, status: "timed_out", error: outcome.error, completedAt: now }
        return { ...current, status: "failed", error: outcome.error, completedAt: now }
      })
    })

  const startAux = (kind: AuxKind): Effect.Effect<void> =>
    mutate((current, now) => {
      if (kind === "judge" && current.judge !== undefined)
        return {
          ...current,
          judge: {
            ...current.judge,
            status: "running",
            startedAt: now,
            completedAt: undefined,
            sessionID: undefined,
            output: undefined,
            winner: undefined,
            reason: undefined,
            error: undefined,
          },
        }
      if (kind === "synthesizer" && current.synthesizer !== undefined)
        return {
          ...current,
          synthesizer: {
            ...current.synthesizer,
            status: "running",
            startedAt: now,
            completedAt: undefined,
            sessionID: undefined,
            output: undefined,
            error: undefined,
          },
        }
      return current
    }).pipe(Effect.asVoid)

  const setAuxSession = (kind: AuxKind, sessionID: string): Effect.Effect<void> =>
    mutate((current) => {
      if (kind === "judge" && current.judge !== undefined)
        return { ...current, judge: { ...current.judge, sessionID } }
      if (kind === "synthesizer" && current.synthesizer !== undefined)
        return { ...current, synthesizer: { ...current.synthesizer, sessionID } }
      return current
    }).pipe(Effect.asVoid)

  const orchestrate = Effect.gen(function* () {
    for (let round = 1; round <= request.maxRounds; round++) {
      const before = yield* SynchronizedRef.get(stateRef)
      const targets = before.workers.flatMap((worker, index) =>
        worker.status === "failed" || worker.status === "timed_out" || (round === 1 && worker.status === "queued")
          ? [index]
          : [],
      )
      if (targets.length === 0) break
      yield* mutate((current) => ({
        ...current,
        workers: current.workers.map((worker, index) =>
          targets.includes(index)
            ? {
                ...worker,
                status: "queued",
                startedAt: undefined,
                completedAt: undefined,
                sessionID: undefined,
                output: undefined,
                error: undefined,
              }
            : worker,
        ),
      }))
      yield* Effect.forEach(targets, (index) => workerAttempt(index, round), {
        concurrency: request.concurrency,
        discard: true,
      })
    }

    const afterWorkers = yield* SynchronizedRef.get(stateRef)
    const candidates = afterWorkers.workers.filter(
      (worker): worker is WorkerSnapshot => worker.status === "completed" && worker.output !== undefined,
    )

    if (candidates.length === 0) {
      return yield* mutate((current, now) => ({
        ...current,
        status: "failed",
        error: "No worker completed successfully.",
        completedAt: now,
        ...(current.judge === undefined || current.judge.status === "completed"
          ? {}
          : { judge: { ...current.judge, status: "failed" as const, error: "Skipped: no worker completed successfully.", completedAt: now } }),
        ...(current.synthesizer === undefined || current.synthesizer.status === "completed"
          ? {}
          : {
              synthesizer: {
                ...current.synthesizer,
                status: "failed" as const,
                error: "Skipped: no worker completed successfully.",
                completedAt: now,
              },
            }),
      }))
    }

    let selected: { readonly worker: string; readonly reason: string } | undefined

    if (request.judge !== undefined) {
      yield* startAux("judge")
      const outcome = yield* runCall(ports, {
        runID: request.id,
        kind: "judge",
        name: "judge",
        agent: request.judge.agent,
        ...(request.judge.model === undefined ? {} : { model: request.judge.model }),
        prompt: judgePrompt(request.prompt, candidates),
        round: 0,
        timeoutMs: request.timeoutMs,
        onSession: (sessionID) => setAuxSession("judge", sessionID),
      })
      if (outcome.status !== "completed") {
        yield* mutate((current, now) => ({
          ...current,
          ...(current.judge === undefined
            ? {}
            : { judge: { ...current.judge, status: outcome.status, error: outcome.error, completedAt: now } }),
        }))
      } else {
        const verdict = parseJudgeVerdict(outcome.output)
        const winner = verdict === undefined ? undefined : findCandidate(candidates, verdict.winner)
        if (verdict === undefined) {
          yield* mutate((current, now) => ({
            ...current,
            ...(current.judge === undefined
              ? {}
              : {
                  judge: {
                    ...current.judge,
                    status: "failed" as const,
                    output: outcome.output,
                    error: 'Judge returned no usable JSON verdict. Expected {"winner":"<candidate name>","reason":"..."}',
                    completedAt: now,
                  },
                }),
          }))
        } else if (winner === undefined) {
          yield* mutate((current, now) => ({
            ...current,
            ...(current.judge === undefined
              ? {}
              : {
                  judge: {
                    ...current.judge,
                    status: "failed" as const,
                    output: outcome.output,
                    error: `Judge picked unknown or failed worker "${verdict.winner}". Valid candidates: ${candidates.map((item) => item.name).join(", ")}.`,
                    completedAt: now,
                  },
                }),
          }))
        } else {
          const reason = verdict.reason?.trim() || "Selected by judge."
          selected = { worker: winner.name, reason }
          yield* mutate((current, now) => ({
            ...current,
            ...(current.judge === undefined
              ? {}
              : {
                  judge: {
                    ...current.judge,
                    status: "completed" as const,
                    output: outcome.output,
                    winner: winner.name,
                    reason,
                    error: undefined,
                    completedAt: now,
                  },
                }),
          }))
        }
      }
    } else if (request.mode === "best_of_n") {
      selected = {
        worker: candidates[0]!.name,
        reason: "No judge configured; the first successful worker was selected.",
      }
    }

    if (request.synthesizer !== undefined) {
      yield* startAux("synthesizer")
      const outcome = yield* runCall(ports, {
        runID: request.id,
        kind: "synthesizer",
        name: "synthesizer",
        agent: request.synthesizer.agent,
        ...(request.synthesizer.model === undefined ? {} : { model: request.synthesizer.model }),
        prompt: synthesizerPrompt(request.prompt, candidates, selected),
        round: 0,
        timeoutMs: request.timeoutMs,
        onSession: (sessionID) => setAuxSession("synthesizer", sessionID),
      })
      yield* mutate((current, now) => {
        if (current.synthesizer === undefined) return current
        if (outcome.status === "completed")
          return {
            ...current,
            synthesizer: {
              ...current.synthesizer,
              status: "completed" as const,
              output: outcome.output,
              error: undefined,
              completedAt: now,
            },
          }
        return {
          ...current,
          synthesizer: {
            ...current.synthesizer,
            status: outcome.status,
            output: undefined,
            error: outcome.error,
            completedAt: now,
          },
        }
      })
    }

    const chosen = selected
    return yield* mutate((current, now) => {
      const workersDone = current.workers.every((worker) => worker.status === "completed")
      const judgeOk = request.judge === undefined || current.judge?.status === "completed"
      const synthOk = request.synthesizer === undefined || current.synthesizer?.status === "completed"
      const status = workersDone && judgeOk && synthOk ? ("completed" as const) : ("partial" as const)
      const selectedOutput =
        chosen === undefined ? undefined : candidates.find((candidate) => candidate.name === chosen.worker)?.output
      const result =
        current.synthesizer?.status === "completed" ? (current.synthesizer.output ?? selectedOutput) : selectedOutput
      return {
        ...current,
        status,
        ...(chosen === undefined ? {} : { selected: chosen }),
        ...(result === undefined ? {} : { result }),
        completedAt: now,
      }
    })
  })

  const failRun = (exit: Exit.Exit<RunState, never>): Effect.Effect<RunState> =>
    Effect.gen(function* () {
      const snapshot = yield* SynchronizedRef.get(stateRef)
      yield* Effect.forEach(collectSessionIDs(snapshot), (sessionID) => ports.stopSession(sessionID), {
        concurrency: 4,
        discard: true,
      })
      const message = Exit.isFailure(exit) ? `Team run failed: ${Cause.pretty(exit.cause)}` : "Team run failed."
      return yield* mutate((current, now) => ({
        ...current,
        status: "failed",
        error: message,
        completedAt: now,
        workers: current.workers.map((worker) =>
          worker.status === "queued" || worker.status === "running"
            ? { ...worker, status: "failed" as const, error: message, completedAt: now }
            : worker,
        ),
        ...(current.judge === undefined ||
        (current.judge.status !== "pending" && current.judge.status !== "running")
          ? {}
          : { judge: { ...current.judge, status: "failed" as const, error: message, completedAt: now } }),
        ...(current.synthesizer === undefined ||
        (current.synthesizer.status !== "pending" && current.synthesizer.status !== "running")
          ? {}
          : { synthesizer: { ...current.synthesizer, status: "failed" as const, error: message, completedAt: now } }),
      }))
    })

  const runFiber = yield* Effect.forkChild(orchestrate)
  const cancelFiber = yield* Effect.forkChild(Effect.as(cancel, "cancel" as const))
  const winner = yield* Effect.raceFirst(
    Fiber.await(runFiber).pipe(Effect.map((exit) => ({ type: "run" as const, exit }))),
    Fiber.await(cancelFiber).pipe(Effect.map(() => ({ type: "cancel" as const }))),
  )

  if (winner.type === "run") {
    yield* Fiber.interrupt(cancelFiber).pipe(Effect.ignore)
    if (Exit.isSuccess(winner.exit)) return winner.exit.value
    return yield* failRun(winner.exit)
  }

  yield* Fiber.interrupt(runFiber)
  const interrupted = yield* Fiber.await(runFiber)
  if (Exit.isSuccess(interrupted)) return interrupted.value
  const snapshot = yield* SynchronizedRef.get(stateRef)
  yield* Effect.forEach(collectSessionIDs(snapshot), (sessionID) => ports.stopSession(sessionID), {
    concurrency: 4,
    discard: true,
  })
  return yield* mutate((current, now) => ({
    ...current,
    status: "cancelled",
    error: "Cancelled.",
    completedAt: now,
    workers: current.workers.map((worker) =>
      worker.status === "queued" || worker.status === "running"
        ? { ...worker, status: "cancelled" as const, error: "Cancelled.", completedAt: now }
        : worker,
    ),
    ...(current.judge === undefined ||
    (current.judge.status !== "pending" && current.judge.status !== "running")
      ? {}
      : { judge: { ...current.judge, status: "cancelled" as const, error: "Cancelled.", completedAt: now } }),
    ...(current.synthesizer === undefined ||
    (current.synthesizer.status !== "pending" && current.synthesizer.status !== "running")
      ? {}
      : {
          synthesizer: { ...current.synthesizer, status: "cancelled" as const, error: "Cancelled.", completedAt: now },
        }),
  }))
})
