export * as PrPlugin from "./pr.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionIdleBackground } from "@opencode/plugin/effect/session"
import { PrLoop } from "@opencode/schema/pr-loop"
import { Session } from "@opencode/schema/session"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { Cause, Clock, Duration, Effect, FiberMap, Option, Schema, Stream } from "effect"
import { KV } from "../kv.js"
import { PrLoopLogic } from "../pr-loop.js"
import { which } from "../util/which.js"

const PREFIX = "session:"
const DEFAULT_MAX_ROUNDS = 10
const MAX_ROUNDS_LIMIT = 30
const GH_TIMEOUT = Duration.seconds(30)
const LOG_TIMEOUT = Duration.seconds(45)
const MAX_OUTPUT_BYTES = 256 * 1024
const MAX_LOG_OUTPUT_BYTES = 96 * 1024
const FIELDS =
  "number,url,title,state,isDraft,headRefName,headRefOid,baseRefName,mergeable,reviewDecision,statusCheckRollup,reviews,comments"
const USAGE = "Usage: /pr <number|url|branch> | status | pause | resume | stop"

let processBoot: string | undefined
const boot = () => (processBoot ??= crypto.randomUUID())

const decodeState = Schema.decodeUnknownOption(PrLoop.State)

type State = typeof PrLoop.State.Type

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const pollDelay = (polls: number) => Duration.millis(Math.min(60_000, 10_000 + Math.max(0, polls) * 5_000))

const statusName = (status: State["status"]) =>
  status === "active" ? "active" : status === "paused" ? "paused" : "done"

function describe(loop: State) {
  const lines = [
    `PR loop ${statusName(loop.status)} for PR ${loop.pr}${loop.number === undefined ? "" : ` (#${loop.number})`}.`,
    `Rounds: ${loop.rounds}/${loop.maxRounds}.${loop.reason ? ` ${loop.reason}` : ""}`,
  ]
  return lines.join("\n")
}

function snapshotText(snapshot: PrLoopLogic.PrSnapshot) {
  const counts = `${snapshot.passing.length} passing, ${snapshot.failing.length} failing, ${snapshot.pending.length} pending`
  const lines = [
    `PR #${snapshot.number} "${snapshot.title}" — ${snapshot.state.toLowerCase()}${snapshot.draft ? " (draft)" : ""}`,
    `${snapshot.url}`,
    `Branch ${snapshot.headRefName || "(detached)"} at ${snapshot.headRefOid.slice(0, 12) || "unknown"} -> ${snapshot.baseRefName || "?"}.`,
    `Checks: ${snapshot.checks.length === 0 ? "none reported" : counts}.`,
  ]
  if (snapshot.failing.length > 0)
    lines.push(`Failing: ${snapshot.failing.map((check) => `${check.name} (${check.conclusion})`).join(", ")}`)
  if (snapshot.pending.length > 0)
    lines.push(`Pending: ${snapshot.pending.map((check) => check.name).join(", ")}`)
  if (snapshot.reviewDecision) lines.push(`Review decision: ${snapshot.reviewDecision}.`)
  return lines.join("\n")
}

const Gh = {
  run(
    proc: AppProcess.Interface,
    directory: string,
    args: string[],
    options?: { readonly maxOutputBytes?: number; readonly timeout?: Duration.Duration },
  ) {
    const executable = which("gh") ?? "gh"
    return proc
      .run(
        ChildProcess.make(executable, args, {
          cwd: directory,
          extendEnv: true,
          stdin: "ignore",
        }),
        {
          maxOutputBytes: options?.maxOutputBytes ?? MAX_OUTPUT_BYTES,
          timeout: options?.timeout ?? GH_TIMEOUT,
        },
      )
      .pipe(
        Effect.map((result) => ({
          ok: result.exitCode === 0,
          stdout: result.stdout.toString("utf8"),
          stderr: result.stderr.toString("utf8"),
        })),
        Effect.catch((error) => Effect.succeed({ ok: false, stdout: "", stderr: error.message })),
      )
  },
}

export const Plugin = define({
  id: "opencode.pr",
  effect: Effect.fn("PrPlugin")(function* (ctx) {
    const proc = yield* AppProcess.Service
    const directory = ctx.location.directory

    const read = Effect.fn("PrPlugin.read")(function* (sessionID: string) {
      return Option.getOrUndefined(decodeState(yield* ctx.storage.get(PREFIX + sessionID)))
    })

    const write = Effect.fn("PrPlugin.write")(function* (sessionID: string, loop: State | undefined) {
      if (loop) yield* ctx.storage.set(PREFIX + sessionID, loop)
      else yield* ctx.storage.remove(PREFIX + sessionID)
    })

    const replace = Effect.fn("PrPlugin.replace")(function* (sessionID: string, expected: State, next: State) {
      const current = yield* read(sessionID)
      if (current?.id !== expected.id || current.updatedAt !== expected.updatedAt || current.status !== expected.status)
        return false
      yield* write(sessionID, next)
      return true
    })

    const settle = Effect.fn("PrPlugin.settle")(function* (
      sessionID: string,
      loop: State,
      status: "paused" | "done",
      reason: string,
    ) {
      return yield* replace(sessionID, loop, {
        ...loop,
        status,
        reason,
        updatedAt: yield* Clock.currentTimeMillis,
      })
    })

    const pauseActive = (sessionID: string, reason: string) =>
      read(sessionID).pipe(
        Effect.flatMap((loop) =>
          loop?.status === "active" ? settle(sessionID, loop, "paused", reason) : Effect.succeed(false),
        ),
      )

    const fetchSnapshot = Effect.fn("PrPlugin.fetchSnapshot")(function* (targetDirectory: string, ref: string) {
      const result = yield* Gh.run(proc, targetDirectory, ["pr", "view", ref, "--json", FIELDS])
      if (!result.ok) {
        const detail = (result.stderr || result.stdout).trim()
        return { ok: false as const, error: `gh pr view ${ref} failed${detail ? `: ${detail}` : ""}` }
      }
      try {
        return { ok: true as const, snapshot: PrLoopLogic.parseSnapshot(JSON.parse(result.stdout)) }
      } catch (error) {
        return { ok: false as const, error: `Could not read gh pr view output: ${messageOf(error)}` }
      }
    })

    const fetchLogs = Effect.fn("PrPlugin.fetchLogs")(function* (
      targetDirectory: string,
      snapshot: PrLoopLogic.PrSnapshot,
    ) {
      const logs: Record<string, string> = {}
      const runs = new Map<string, string>()
      for (const check of snapshot.failing.slice(0, 3)) {
        const runId = PrLoopLogic.extractRunId(check.url)
        if (!runId) continue
        let output = runs.get(runId)
        if (output === undefined) {
          const result = yield* Gh.run(proc, targetDirectory, ["run", "view", runId, "--log-failed"], {
            maxOutputBytes: MAX_LOG_OUTPUT_BYTES,
            timeout: LOG_TIMEOUT,
          })
          output = result.ok ? result.stdout : result.stderr || result.stdout
          runs.set(runId, output)
        }
        if (output.trim()) logs[check.name] = output
      }
      return logs
    })

    const inspect = Effect.fn("PrPlugin.inspect")(function* (
      targetDirectory: string,
      loop: Pick<State, "pr" | "feedbackSince" | "rounds" | "maxRounds" | "stalls" | "polls" | "lastSignature">,
    ) {
      const fetched = yield* fetchSnapshot(targetDirectory, loop.pr)
      if (!fetched.ok) return { ok: false as const, error: fetched.error }
      const snapshot = fetched.snapshot
      const notes = PrLoopLogic.feedback(snapshot, loop.feedbackSince)
      const logs = snapshot.failing.length > 0 ? yield* fetchLogs(targetDirectory, snapshot) : undefined
      const state: PrLoopLogic.DecisionState = {
        rounds: loop.rounds,
        maxRounds: loop.maxRounds,
        ...(loop.stalls === undefined ? {} : { stalls: loop.stalls }),
        ...(loop.polls === undefined ? {} : { polls: loop.polls }),
        ...(loop.lastSignature === undefined ? {} : { lastSignature: loop.lastSignature }),
      }
      const decision = PrLoopLogic.decide({
        snapshot,
        feedback: notes,
        ...(logs === undefined ? {} : { logs }),
        state,
      })
      return { ok: true as const, snapshot, decision }
    })

    const notify = (sessionID: Session.ID, text: string, description: string, metadata: Record<string, unknown>) =>
      ctx.session.synthetic({
        sessionID,
        text,
        description,
        metadata: { source: "pr-loop", ...metadata },
      })

    const wake = (sessionID: Session.ID, text: string, metadata: Record<string, unknown>) =>
      ctx.session.prompt({
        sessionID,
        text,
        delivery: "queue",
        metadata: { source: "pr-loop", ...metadata },
      })

    const timers = yield* FiberMap.make<string>()

    const cancelTimer = (sessionID: string) => FiberMap.remove(timers, sessionID)

    const advance: (
      sessionID: Session.ID,
      loop: State,
      decision: PrLoopLogic.Decision,
      mode: "idle" | "poll",
    ) => Effect.Effect<void, unknown> = Effect.fn("PrPlugin.advance")(function* (
      sessionID: Session.ID,
      loop: State,
      decision: PrLoopLogic.Decision,
      mode: "idle" | "poll",
    ) {
      if (decision.kind === "fix") {
        const now = yield* Clock.currentTimeMillis
        const next: State = {
          ...loop,
          rounds: loop.rounds + 1,
          stalls: decision.stalls,
          lastSignature: decision.signature,
          feedbackSince: now,
          polls: 0,
          updatedAt: now,
        }
        if (!(yield* replace(sessionID, loop, next))) return
        if (mode === "idle") {
          yield* notify(sessionID, decision.prompt, `PR loop: ${decision.reason}`, {
            prLoopID: next.id,
            round: next.rounds,
          })
        } else {
          yield* wake(sessionID, decision.prompt, { prLoopID: next.id, round: next.rounds })
        }
        return
      }
      if (decision.kind === "wait") {
        const now = yield* Clock.currentTimeMillis
        const next: State = {
          ...loop,
          polls: (loop.polls ?? 0) + 1,
          updatedAt: now,
        }
        if (!(yield* replace(sessionID, loop, next))) return
        yield* cancelTimer(sessionID)
        yield* schedulePoll(sessionID, next)
        return
      }
      const status = decision.kind === "done" ? "done" : "paused"
      const settled = yield* settle(sessionID, loop, status, decision.reason)
      if (!settled) return
      yield* cancelTimer(sessionID)
      const label = decision.kind === "done" ? "PR loop complete" : "PR loop paused"
      const text =
        decision.kind === "done"
          ? `${label}: ${decision.reason} Report the final PR status to the user and stop.`
          : `${label}: ${decision.reason} Tell the user what is blocking the PR loop and stop.`
      const metadata = { prLoopID: loop.id }
      if (mode === "idle") yield* notify(sessionID, text, `${label}: ${decision.reason}`, metadata)
      else yield* wake(sessionID, text, metadata)
    })

    const pollOnce: (sessionID: Session.ID, loopID: string) => Effect.Effect<void, unknown> = Effect.fn("PrPlugin.pollOnce")(function* (sessionID: Session.ID, loopID: string) {
      const loop = yield* read(sessionID)
      if (loop?.status !== "active" || loop.id !== loopID) return
      const inspected = yield* inspect(loop.directory, loop)
      if (!inspected.ok) {
        const settled = yield* settle(sessionID, loop, "paused", `PR loop stopped: ${inspected.error}`)
        yield* cancelTimer(sessionID)
        if (settled)
          yield* wake(sessionID, `PR loop paused: ${inspected.error} Tell the user what failed and stop.`, {
            prLoopID: loop.id,
          })
        return
      }
      yield* advance(sessionID, loop, inspected.decision, "poll")
    })

    function schedulePoll(sessionID: Session.ID, loop: State): Effect.Effect<void> {
      const loopID = loop.id
      return FiberMap.run(
        timers,
        sessionID,
        Effect.sleep(pollDelay(loop.polls ?? 0)).pipe(
          Effect.andThen(
            pollOnce(sessionID, loopID).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("PR loop poll failed", { sessionID, cause }).pipe(
                      Effect.andThen(pauseActive(sessionID, "The PR loop stopped after an error")),
                      Effect.andThen(cancelTimer(sessionID)),
                      Effect.catchCause(() => Effect.void),
                    ),
              ),
            ),
          ),
        ),
      ).pipe(Effect.asVoid)
    }

    const start = Effect.fn("PrPlugin.start")(function* (
      sessionID: Session.ID,
      ref: string,
      maxRounds: number,
    ) {
      const target = ref.trim()
      if (!target) return yield* Effect.fail(new Error(USAGE))
      if (target.startsWith("-"))
        return yield* Effect.fail(new Error("A PR reference cannot start with '-'."))
      const existing = yield* read(sessionID)
      if (existing?.status === "active")
        return yield* Effect.fail(
          new Error(`A PR loop is already active for PR ${existing.pr}. Stop it with /pr stop first.\n${describe(existing)}`),
        )
      yield* cancelTimer(sessionID)
      const now = yield* Clock.currentTimeMillis
      const draft: State = {
        id: crypto.randomUUID(),
        pr: target,
        directory,
        status: "active",
        rounds: 0,
        maxRounds,
        polls: 0,
        feedbackSince: 0,
        boot: boot(),
        updatedAt: now,
      }
      const inspected = yield* inspect(directory, draft)
      if (!inspected.ok) return yield* Effect.fail(new Error(inspected.error))
      const { snapshot, decision } = inspected
      const identified: State = {
        ...draft,
        number: snapshot.number,
        url: snapshot.url,
        updatedAt: yield* Clock.currentTimeMillis,
      }
      if (decision.kind === "done" || decision.kind === "pause") {
        yield* write(sessionID, {
          ...identified,
          status: decision.kind === "done" ? "done" : "paused",
          reason: decision.reason,
        })
        return {
          loop: { ...identified, status: decision.kind === "done" ? ("done" as const) : ("paused" as const), reason: decision.reason },
          snapshot,
          decision,
        }
      }
      if (decision.kind === "fix") {
        const next: State = {
          ...identified,
          rounds: 1,
          stalls: decision.stalls,
          lastSignature: decision.signature,
          feedbackSince: yield* Clock.currentTimeMillis,
          polls: 0,
        }
        yield* write(sessionID, next)
        yield* notify(
          sessionID,
          `A PR loop is now active for PR #${snapshot.number}. Fix the failures below now, then end your turn; the loop re-checks CI and wakes you if more work is needed.\n\n${decision.prompt}`,
          `PR loop: ${decision.reason}`,
          { prLoopID: next.id, round: next.rounds },
        )
        return { loop: next, snapshot, decision }
      }
      // Waiting on pending checks: acknowledge briefly and let the poll timer wake the session.
      yield* write(sessionID, identified)
      yield* notify(
        sessionID,
        `A PR loop is now active for PR #${snapshot.number}. ${decision.reason}. Do not wait for CI in a shell: acknowledge briefly and end your turn; the loop wakes this session when checks finish.`,
        `PR loop: waiting for CI on PR #${snapshot.number}`,
        { prLoopID: identified.id },
      )
      return { loop: identified, snapshot, decision }
    })

    const describeActive = Effect.fn("PrPlugin.describeActive")(function* (sessionID: Session.ID) {
      const loop = yield* read(sessionID)
      return loop ? describe(loop) : "No PR loop in this session."
    })

    const control = Effect.fn("PrPlugin.control")(function* (
      sessionID: Session.ID,
      action: "status" | "pause" | "resume" | "stop",
    ) {
      const loop = yield* read(sessionID)
      if (action === "status") return yield* describeActive(sessionID)
      if (!loop) return yield* Effect.fail(new Error("No PR loop in this session."))
      if (action === "pause") {
        if (loop.status !== "active") return yield* Effect.fail(new Error(`No active PR loop to pause.\n${describe(loop)}`))
        yield* cancelTimer(sessionID)
        const next: State = {
          ...loop,
          status: "paused",
          reason: "Paused by the user",
          updatedAt: yield* Clock.currentTimeMillis,
        }
        yield* write(sessionID, next)
        return describe(next)
      }
      if (action === "resume") {
        if (loop.status !== "paused") return yield* Effect.fail(new Error(`No paused PR loop to resume.\n${describe(loop)}`))
        const next: State = {
          ...loop,
          status: "active",
          reason: undefined,
          stalls: 0,
          lastSignature: undefined,
          polls: 0,
          updatedAt: yield* Clock.currentTimeMillis,
        }
        const cleaned = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)) as State
        yield* write(sessionID, cleaned)
        return describe(cleaned)
      }
      yield* cancelTimer(sessionID)
      const next: State = {
        ...loop,
        status: "done",
        reason: "Stopped by the user",
        updatedAt: yield* Clock.currentTimeMillis,
      }
      yield* write(sessionID, next)
      return describe(next)
    })

    const idle = Effect.fn("PrPlugin.idle")(function* (
      sessionID: Session.ID,
      background: ReadonlyArray<SessionIdleBackground>,
    ) {
      const loop = yield* read(sessionID)
      if (loop?.status !== "active") return
      yield* cancelTimer(sessionID)
      if (loop.boot !== boot()) {
        yield* settle(sessionID, loop, "paused", "The server restarted while the PR loop was active")
        return
      }
      if (
        background.some(
          (work) =>
            work.sessionID === sessionID &&
            (work.kind === "subagent" ||
              work.kind === "codemode" ||
              work.kind === "image" ||
              work.kind === "video" ||
              work.kind === "shell"),
        )
      )
        return
      const inspected = yield* inspect(loop.directory, loop)
      if (!inspected.ok) {
        const reason = `PR loop stopped: ${inspected.error}`
        const settled = yield* settle(sessionID, loop, "paused", reason)
        if (settled) yield* notify(sessionID, `PR loop paused: ${reason} Tell the user what failed and stop.`, "PR loop: paused", { prLoopID: loop.id })
        return
      }
      yield* advance(sessionID, loop, inspected.decision, "idle")
    })

    yield* ctx.session.hook("experimental.idle", (event) =>
      idle(event.sessionID, event.background).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("PR loop continuation failed", { sessionID: event.sessionID, cause }).pipe(
                Effect.andThen(pauseActive(event.sessionID, "The PR loop stopped after an error")),
                Effect.asVoid,
                Effect.catchCause(() => Effect.void),
              ),
        ),
      ),
    )

    yield* ctx.event
      .subscribe({
        types: [
          "session.execution.started",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
          "session.step.started",
        ],
      })
      .pipe(
        Stream.runForEach((event) => {
          const sessionID = event.data.sessionID
          if (event.type === "session.deleted")
            return cancelTimer(sessionID).pipe(Effect.andThen(ctx.storage.remove(PREFIX + sessionID)))
          if (event.type === "session.step.started") return Effect.void
          if (event.type === "session.execution.started") return cancelTimer(sessionID)
          if (event.type === "session.execution.interrupted" && event.data.reason !== "user") return Effect.void
          const reason =
            event.type === "session.execution.failed"
              ? `The session failed: ${event.data.error.message}`
              : "Stopped by the user"
          return cancelTimer(sessionID).pipe(
            Effect.andThen(pauseActive(sessionID, reason)),
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to pause PR loop", { sessionID, cause }),
            ),
          )
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

    // Pause active loops left by an earlier process and drop loops of deleted Sessions.
    yield* Effect.gen(function* () {
      const stored = yield* KV.scanAll(ctx.storage, PREFIX, 100)
      yield* Effect.forEach(
        stored,
        (entry) =>
          Effect.gen(function* () {
            const sessionID = entry.key.slice(PREFIX.length)
            const session = yield* ctx.session.get({ sessionID: Session.ID.make(sessionID) }).pipe(Effect.option)
            if (Option.isNone(session)) return yield* ctx.storage.remove(entry.key)
            const loop = Option.getOrUndefined(decodeState(entry.value))
            if (loop?.status !== "active" || loop.boot === boot()) return
            yield* settle(sessionID, loop, "paused", "The server restarted while the PR loop was active")
          }),
        { discard: true },
      )
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to clean up PR loops left by an earlier process", { cause })),
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "pr",
        description: "run a PR/CI fix loop until checks pass [<pr>|status|pause|resume|stop]",
        execute: (input) =>
          Effect.gen(function* () {
            const text = input.prompt.text.trim()
            const controlWord = text.toLowerCase()
            if (text === "") return yield* Effect.fail(new Error(`${yield* describeActive(input.sessionID)}\n${USAGE}`))
            if (controlWord === "status" || controlWord === "pause" || controlWord === "resume" || controlWord === "stop") {
              const message = yield* control(input.sessionID, controlWord)
              yield* notify(input.sessionID, message, "PR loop", {})
              return
            }
            const started = yield* start(input.sessionID, text, DEFAULT_MAX_ROUNDS)
            if (started.decision.kind === "done" || started.decision.kind === "pause") {
              yield* notify(
                input.sessionID,
                `PR loop not started for PR #${started.snapshot.number}: ${started.decision.reason}`,
                "PR loop",
                { prLoopID: started.loop.id },
              )
            }
          }).pipe(Effect.asVoid),
      })
    })

    yield* ctx.tool.transform((editor) => {
      editor.namespace({
        name: "pr",
        description:
          "Inspect GitHub pull requests and drive a PR/CI fix loop: after each turn it checks CI and review feedback with gh, asks the session to fix failures, waits for pending checks without blocking a shell, and stops on success, repeated stalls or the round limit.",
      })
      editor.add({
        name: "loop",
        description:
          "Start, inspect, pause, resume or stop a PR/CI fix loop for a GitHub pull request in this workspace. Start with the PR number, URL or branch; the loop wakes this session when checks fail or finish, so do not poll CI with gh pr checks --watch or sleeps.",
        input: Schema.Struct({
          action: Schema.Literals(["start", "status", "pause", "resume", "stop"]),
          pr: Schema.optional(Schema.String.annotate({ description: "PR number, URL or branch when action is start." })),
          maxRounds: Schema.optional(
            Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_ROUNDS_LIMIT })).annotate({
              description: `Maximum fix rounds before the loop pauses (default ${DEFAULT_MAX_ROUNDS}).`,
            }),
          ),
        }),
        options: { namespace: "pr", codemode: true },
        execute: (input, context) => {
          const sessionID = context.sessionID
          const task =
            input.action === "start"
              ? input.pr === undefined
                ? Effect.fail(new ToolFailure({ message: "pr is required for action start" }))
                : start(sessionID, input.pr, input.maxRounds ?? DEFAULT_MAX_ROUNDS).pipe(
                    Effect.map((started) =>
                      started.decision.kind === "fix" || started.decision.kind === "wait"
                        ? `${describe(started.loop)}\n${snapshotText(started.snapshot)}\nThe loop will continue when this turn ends.`
                        : `${describe(started.loop)}\n${snapshotText(started.snapshot)}`,
                    ),
                  )
              : input.action === "status"
                ? describeActive(sessionID)
                : control(sessionID, input.action)
          return task.pipe(
            Effect.map((text) => ({ content: text })),
            Effect.mapError((error) => (error instanceof ToolFailure ? error : new ToolFailure({ message: messageOf(error), error }))),
          )
        },
      })
      editor.add({
        name: "status",
        description: "Read the current GitHub pull request state with gh: checks, review decision and recent feedback.",
        input: Schema.Struct({
          pr: Schema.optional(Schema.String.annotate({ description: "PR number, URL or branch; defaults to the active loop's PR or the current branch." })),
        }),
        options: { namespace: "pr", codemode: { idempotent: true } },
        execute: (input, context) =>
          Effect.gen(function* () {
            const loop = yield* read(context.sessionID)
            const ref = input.pr?.trim() || loop?.pr
            if (ref?.startsWith("-")) return yield* new ToolFailure({ message: "A PR reference cannot start with '-'." })
            const fetched = yield* fetchSnapshot(directory, ref ?? "")
            if (!fetched.ok) return yield* new ToolFailure({ message: fetched.error })
            const notes = PrLoopLogic.feedback(fetched.snapshot, 0)
            const lines = [snapshotText(fetched.snapshot)]
            if (notes.length > 0) lines.push(`Recent review feedback:\n${notes.map((note) => `- ${note}`).join("\n")}`)
            return { content: lines.join("\n") }
          }).pipe(
            Effect.mapError((error) =>
              error instanceof ToolFailure ? error : new ToolFailure({ message: messageOf(error), error }),
            ),
          ),
      })
    })
  }),
})
