export * as TeamPlugin from "./team.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Cause, Clock, Deferred, Effect, Option, Ref, Result, Schema, Stream } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Job } from "../job.js"
import { KV } from "../kv.js"
import { Model } from "../model.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { SessionSchema } from "../session/schema.js"
import { SessionStopTree } from "../session/stop-tree.js"
import { SubagentCompletion } from "../session/subagent-completion.js"
import * as TeamEngine from "../team/engine.js"
import { asToolFailure, errorMessage, renderRun, renderSummary } from "../team/format.js"
import { prepareRun, type PrepareInput, type Prepared } from "../team/prepare.js"
import * as Team from "../team/schema.js"

const PREFIX = "run:"
const STATUS_LIMIT = 20

// Identifies this server process. A run left running by an earlier process is settled as failed on the next boot
// instead of showing as running while nothing drives it. Created lazily because Workers forbid random values at module load.
let processBoot: string | undefined
const boot = () => (processBoot ??= crypto.randomUUID())

export const Plugin = define({
  id: "opencode.team",
  effect: Effect.fn("TeamPlugin")(function* (ctx) {
    const scope = yield* Effect.scope
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const { stopTree } = SessionStopTree.make(sessions, jobs)
    const controls = new Map<
      string,
      { readonly cancel: Deferred.Deferred<void>; readonly done: Deferred.Deferred<Team.RunState> }
    >()

    const decodeState = Team.decodeRunState
    const readRun = (id: string) =>
      ctx.storage.get(PREFIX + id).pipe(
        Effect.map((value) => (value === undefined ? undefined : Option.getOrUndefined(decodeState(value)))),
      )
    const encodeRun = Schema.encodeSync(Team.RunState)
    const saveRun = (state: Team.RunState) => ctx.storage.set(PREFIX + state.id, encodeRun(state) as Schema.Json)

    const stopSession = (sessionID: string) =>
      stopTree(SessionSchema.ID.make(sessionID)).pipe(
        Effect.catchCause((cause) => Effect.logWarning("team child session cleanup failed", { sessionID, cause })),
      )

    const runsForSession = (sessionID: SessionSchema.ID) =>
      KV.scanAll(ctx.storage, PREFIX, 100).pipe(
        Effect.map((entries) =>
          entries
            .flatMap((entry) => {
              const run = Option.getOrUndefined(decodeState(entry.value))
              return run !== undefined && run.sessionID === sessionID ? [run] : []
            })
            .sort((left, right) => right.createdAt - left.createdAt)
            .slice(0, STATUS_LIMIT),
        ),
      )

    const ownedRun = (id: string, sessionID: SessionSchema.ID): Effect.Effect<Team.RunState, ToolFailure> =>
      readRun(id).pipe(
        Effect.flatMap((run) =>
          run === undefined || run.sessionID !== sessionID
            ? Effect.fail(new ToolFailure({ message: `Team run not found: ${id}` }))
            : Effect.succeed(run),
        ),
      )

    const prepare = (input: Omit<PrepareInput, "boot">) =>
      prepareRun({ sessions, agents, models, config, permission }, { ...input, boot: boot() })

    const runChild = (
      parent: SessionSchema.Info,
      input: TeamEngine.SubagentRunInput,
    ): Effect.Effect<string, TeamEngine.SubagentError> =>
      Effect.gen(function* () {
        const childRef = yield* Ref.make<SessionSchema.ID | undefined>(undefined)
        const lastAssistant = (sessionID: SessionSchema.ID) =>
          sessions.messages({ sessionID, limit: 1, order: "desc", type: "assistant" }).pipe(
            Effect.map(([message]) => (message?.type === "assistant" ? message : undefined)),
            Effect.mapError(
              (error) =>
                new TeamEngine.SubagentError({
                  message: `Failed to read session ${sessionID}: ${errorMessage(error)}`,
                }),
            ),
          )
        const title =
          input.kind === "worker"
            ? `Team worker ${input.name}`
            : input.kind === "judge"
              ? "Team judge"
              : "Team synthesizer"
        const body = Effect.gen(function* () {
          // Creation, tracking, and persistence run uninterruptibly so an interruption cannot lose a created child
          // that no cleanup path knows about. The finalizer below stops whatever childRef points at.
          const child = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const created = yield* sessions
                .create({
                  parentID: parent.id,
                  title,
                  agent: Agent.ID.make(input.agent),
                  ...(input.model === undefined ? {} : { model: input.model }),
                  metadata: {
                    ...(parent.metadata ?? {}),
                    team: { runID: input.runID, kind: input.kind, name: input.name },
                  },
                })
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new TeamEngine.SubagentError({
                        message: `Failed to create ${input.kind} session: ${errorMessage(error)}`,
                      }),
                  ),
                )
              yield* Ref.set(childRef, created.id)
              yield* input.onSession(created.id)
              return created
            }),
          )
          yield* sessions
            .prompt({ sessionID: child.id, text: input.prompt, resume: false })
            .pipe(
              Effect.mapError(
                (error) =>
                  new TeamEngine.SubagentError({
                    message: `Failed to start ${input.kind} session ${child.id}: ${errorMessage(error)}`,
                  }),
              ),
            )
          const resumed = yield* Effect.result(sessions.resume(child.id))
          const last = yield* lastAssistant(child.id)
          if (last?.error !== undefined)
            return yield* new TeamEngine.SubagentError({ message: last.error.message })
          if (Result.isFailure(resumed))
            return yield* new TeamEngine.SubagentError({ message: errorMessage(resumed.failure) })
          return SubagentCompletion.text(last)
        })
        return yield* body.pipe(
          Effect.ensuring(
            Effect.flatMap(Ref.get(childRef), (childID) =>
              childID === undefined ? Effect.void : stopTree(childID).pipe(Effect.ignore),
            ),
          ),
        )
      })

    const failStoredRun = (id: string, message: string): Effect.Effect<Team.RunState> =>
      Effect.gen(function* () {
        const existing = yield* readRun(id)
        if (existing === undefined) return yield* Effect.die(new Error(`Team run disappeared: ${id}`))
        yield* Effect.forEach(TeamEngine.collectSessionIDs(existing), stopSession, {
          concurrency: 4,
          discard: true,
        })
        const now = yield* Clock.currentTimeMillis
        const failed: Team.RunState = {
          ...existing,
          status: "failed",
          error: message,
          updatedAt: now,
          completedAt: now,
          workers: existing.workers.map((worker) =>
            worker.status === "queued" || worker.status === "running"
              ? { ...worker, status: "failed" as const, error: message, completedAt: now }
              : worker,
          ),
          ...(existing.judge === undefined ||
          (existing.judge.status !== "pending" && existing.judge.status !== "running")
            ? {}
            : { judge: { ...existing.judge, status: "failed" as const, error: message, completedAt: now } }),
          ...(existing.synthesizer === undefined ||
          (existing.synthesizer.status !== "pending" && existing.synthesizer.status !== "running")
            ? {}
            : {
                synthesizer: {
                  ...existing.synthesizer,
                  status: "failed" as const,
                  error: message,
                  completedAt: now,
                },
              }),
        }
        yield* saveRun(failed)
        return failed
      })

    const startRun = (prepared: Prepared): Effect.Effect<Team.RunState, ToolFailure> =>
      Effect.gen(function* () {
        const id = prepared.request.id
        const now = yield* Clock.currentTimeMillis
        const initial = TeamEngine.initialState(prepared.request, now)
        yield* saveRun(initial).pipe(
          Effect.mapError((error) => new ToolFailure({ message: `Failed to persist team run ${id}.`, error })),
        )
        const cancel = yield* Deferred.make<void>()
        const done = yield* Deferred.make<Team.RunState>()
        const control = { cancel, done }
        controls.set(id, control)
        const ports: TeamEngine.Ports = {
          persist: saveRun,
          stopSession,
          runSubagent: (call) => runChild(prepared.parent, call),
        }
        const background = Effect.gen(function* () {
          const final = yield* TeamEngine.run(
            prepared.request,
            initial,
            Deferred.await(cancel),
            ports,
          ).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : failStoredRun(id, `Team run failed: ${Cause.pretty(cause)}`),
            ),
          )
          yield* Deferred.succeed(done, final).pipe(Effect.asVoid)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (controls.get(id) === control) controls.delete(id)
            }),
          ),
        )
        yield* background.pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
        return initial
      })

    const cancelPersisted = (run: Team.RunState, message: string): Effect.Effect<Team.RunState> =>
      Effect.gen(function* () {
        yield* Effect.forEach(TeamEngine.collectSessionIDs(run), stopSession, { concurrency: 4, discard: true })
        const now = yield* Clock.currentTimeMillis
        const cancelled: Team.RunState = {
          ...run,
          status: "cancelled",
          error: message,
          updatedAt: now,
          completedAt: now,
          workers: run.workers.map((worker) =>
            worker.status === "queued" || worker.status === "running"
              ? { ...worker, status: "cancelled" as const, error: message, completedAt: now }
              : worker,
          ),
          ...(run.judge === undefined || (run.judge.status !== "pending" && run.judge.status !== "running")
            ? {}
            : { judge: { ...run.judge, status: "cancelled" as const, error: message, completedAt: now } }),
          ...(run.synthesizer === undefined ||
          (run.synthesizer.status !== "pending" && run.synthesizer.status !== "running")
            ? {}
            : {
                synthesizer: {
                  ...run.synthesizer,
                  status: "cancelled" as const,
                  error: message,
                  completedAt: now,
                },
              }),
        }
        yield* saveRun(cancelled)
        return cancelled
      })

    const cancelRun = (sessionID: SessionSchema.ID, id: string): Effect.Effect<Team.RunState, ToolFailure> =>
      Effect.gen(function* () {
        const run = yield* ownedRun(id, sessionID)
        if (run.status !== "running") return run
        const control = controls.get(id)
        if (control !== undefined) {
          yield* Deferred.succeed(control.cancel, undefined).pipe(Effect.asVoid)
          return yield* Deferred.await(control.done)
        }
        return yield* cancelPersisted(run, "Cancelled.")
      })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "team_run",
          options: { codemode: true },
          description:
            "Start an agent team in the background. Every worker receives the same prompt in its own child session, with optional per-worker agent, model, and variant overrides. Workers run in bounded parallel waves; failed or timed-out workers retry in later waves up to maxRounds. An optional judge picks a winner and an optional synthesizer merges the completed outputs. Returns immediately with a run id; poll team_status and stop with team_cancel.",
          input: Team.TeamRunInput,
          output: Team.RunState,
          execute: (input, context) =>
            Effect.gen(function* () {
              const prepared = yield* prepare({
                mode: "team",
                sessionID: context.sessionID,
                prompt: input.prompt,
                workers: input.workers,
                judge: input.judge,
                synthesizer: input.synthesizer,
                concurrency: input.concurrency,
                timeoutMs: input.timeoutMs,
                maxRounds: input.maxRounds,
                permissionBase: Permission.invocation(context),
              })
              const run = yield* startRun(prepared)
              return {
                output: run,
                content: [
                  renderRun(run),
                  "",
                  "The team runs in the background. Use team_status to check progress and collect outputs, or team_cancel to stop it and clean up its child sessions.",
                ].join("\n"),
                metadata: { runID: run.id, status: run.status },
              }
            }).pipe(Effect.mapError(asToolFailure)),
        })

        editor.add({
          name: "best_of_n",
          options: { codemode: true },
          description:
            "Start a best-of-N run in the background: N candidates receive the same prompt in parallel child sessions, optionally with per-candidate agent, model, and variant overrides. An optional judge picks the best completed candidate; without a judge the first completed candidate by worker order is selected. An optional synthesizer merges the completed outputs. Failed or timed-out candidates retry up to maxRounds. Returns immediately with a run id; poll team_status and stop with team_cancel.",
          input: Team.BestOfNInput,
          output: Team.RunState,
          execute: (input, context) =>
            Effect.gen(function* () {
              const prepared = yield* prepare({
                mode: "best_of_n",
                sessionID: context.sessionID,
                prompt: input.prompt,
                workers: input.workers,
                n: input.n,
                agent: input.agent,
                model: input.model,
                variant: input.variant,
                judge: input.judge,
                synthesizer: input.synthesizer,
                concurrency: input.concurrency,
                timeoutMs: input.timeoutMs,
                maxRounds: input.maxRounds,
                permissionBase: Permission.invocation(context),
              })
              const run = yield* startRun(prepared)
              return {
                output: run,
                content: [
                  renderRun(run),
                  "",
                  "The best-of-N run runs in the background. Use team_status to check progress and collect outputs, or team_cancel to stop it and clean up its child sessions.",
                ].join("\n"),
                metadata: { runID: run.id, status: run.status },
              }
            }).pipe(Effect.mapError(asToolFailure)),
        })

        editor.add({
          name: "team_status",
          options: { codemode: true },
          description:
            "Check team runs from this session. With an id, return the full run state including worker outputs, judge verdict, synthesis, and errors. Without an id, list recent runs for this session with their statuses.",
          input: Team.StatusInput,
          output: Team.StatusOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              if (input.id !== undefined) {
                const id = input.id.trim()
                if (id.length === 0) return yield* new ToolFailure({ message: "Team run id must not be empty." })
                const run = yield* ownedRun(id, context.sessionID)
                return {
                  output: TeamEngine.statusOutput([run], run),
                  content: renderRun(run),
                  metadata: { runID: run.id, status: run.status },
                }
              }
              const runs = yield* runsForSession(context.sessionID)
              const content =
                runs.length === 0
                  ? "No team runs in this session."
                  : ["Team runs in this session (newest first):", ...runs.map(renderSummary)].join("\n")
              return {
                output: TeamEngine.statusOutput(runs),
                content,
                metadata: { runs: runs.length },
              }
            }).pipe(Effect.mapError(asToolFailure)),
        })

        editor.add({
          name: "team_cancel",
          options: { codemode: true },
          description:
            "Cancel a team run from this session. Stops every child session and background worker, waits for cleanup, and keeps outputs that already completed. Cancelling a finished run returns its final state unchanged.",
          input: Team.CancelInput,
          output: Team.RunState,
          execute: (input, context) =>
            Effect.gen(function* () {
              const id = input.id.trim()
              if (id.length === 0) return yield* new ToolFailure({ message: "Team run id must not be empty." })
              const run = yield* cancelRun(context.sessionID, id)
              return {
                output: run,
                content: renderRun(run),
                metadata: { runID: run.id, status: run.status },
              }
            }).pipe(Effect.mapError(asToolFailure)),
        })
      })
      .pipe(Effect.orDie)

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "team",
        description: "run an agent team, or check and cancel its runs [status [id] | cancel [id]]",
        execute: (input) =>
          Effect.gen(function* () {
            const text = input.prompt.text.trim()
            if (text.length === 0)
              return yield* Effect.fail(
                new Error("Usage: /team <prompt> | /team run <prompt> | /team status [id] | /team cancel [id]"),
              )
            const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text)
            const first = match?.[1] ?? ""
            const rest = (match?.[2] ?? "").trim()

            if (first === "status") {
              const args = rest.split(/\s+/).filter(Boolean)
              if (args.length > 1)
                return yield* Effect.fail(new Error("Usage: /team status [id]"))
              if (args.length === 1) {
                const run = yield* ownedRun(args[0]!, input.sessionID)
                yield* ctx.session.synthetic({
                  sessionID: input.sessionID,
                  text: renderRun(run),
                  metadata: { source: "team", kind: "status", runID: run.id },
                  delivery: input.delivery,
                })
                return
              }
              const runs = yield* runsForSession(input.sessionID)
              const body =
                runs.length === 0
                  ? "No team runs in this session."
                  : ["Team runs in this session (newest first):", ...runs.map(renderSummary)].join("\n")
              yield* ctx.session.synthetic({
                sessionID: input.sessionID,
                text: body,
                metadata: { source: "team", kind: "status" },
                delivery: input.delivery,
              })
              return
            }

            if (first === "cancel") {
              const args = rest.split(/\s+/).filter(Boolean)
              if (args.length > 1) return yield* Effect.fail(new Error("Usage: /team cancel [id]"))
              let id = args[0]
              if (id === undefined) {
                const runs = yield* runsForSession(input.sessionID)
                const active = runs.filter((run) => run.status === "running")
                if (active.length === 0) return yield* Effect.fail(new Error("No active team run to cancel."))
                if (active.length > 1)
                  return yield* Effect.fail(
                    new Error(
                      `Multiple active team runs; specify an id: ${active.map((run) => run.id).join(", ")}`,
                    ),
                  )
                id = active[0]!.id
              }
              const run = yield* cancelRun(input.sessionID, id)
              yield* ctx.session.synthetic({
                sessionID: input.sessionID,
                text: renderRun(run),
                metadata: { source: "team", kind: "cancel", runID: run.id },
                delivery: input.delivery,
              })
              return
            }

            const promptText = first === "run" ? rest : text
            if (promptText.length === 0) return yield* Effect.fail(new Error("Usage: /team <prompt>"))
            const prepared = yield* prepare({
              mode: "best_of_n",
              sessionID: input.sessionID,
              prompt: promptText,
              n: 3,
              judge: {},
              permissionBase: { sessionID: input.sessionID },
            })
            const run = yield* startRun(prepared)
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              text: [
                `Started team run ${run.id} (best-of-3 with judge).`,
                "Use /team status or /team status <id> to collect results, or /team cancel <id> to stop it.",
              ].join("\n"),
              metadata: { source: "team", kind: "started", runID: run.id },
              delivery: input.delivery,
            })
          }).pipe(Effect.mapError((error) => new Error(errorMessage(error)))),
      })
    })

    // A run left running by an earlier process has no live fiber, so settle it rather than leaving status stuck.
    const settleStale = Effect.gen(function* () {
      const entries = yield* KV.scanAll(ctx.storage, PREFIX, 100)
      yield* Effect.forEach(
        entries,
        (entry) =>
          Effect.gen(function* () {
            const run = Option.getOrUndefined(decodeState(entry.value))
            if (run === undefined) {
              yield* ctx.storage.remove(entry.key)
              return
            }
            if (run.status !== "running" || run.boot === boot()) return
            const message = "The server restarted while the team run was active."
            const now = yield* Clock.currentTimeMillis
            yield* Effect.forEach(TeamEngine.collectSessionIDs(run), stopSession, {
              concurrency: 4,
              discard: true,
            })
            const failed: Team.RunState = {
              ...run,
              status: "failed",
              error: message,
              updatedAt: now,
              completedAt: now,
              workers: run.workers.map((worker) =>
                worker.status === "queued" || worker.status === "running"
                  ? { ...worker, status: "failed" as const, error: message, completedAt: now }
                  : worker,
              ),
              ...(run.judge === undefined || (run.judge.status !== "pending" && run.judge.status !== "running")
                ? {}
                : { judge: { ...run.judge, status: "failed" as const, error: message, completedAt: now } }),
              ...(run.synthesizer === undefined ||
              (run.synthesizer.status !== "pending" && run.synthesizer.status !== "running")
                ? {}
                : {
                    synthesizer: {
                      ...run.synthesizer,
                      status: "failed" as const,
                      error: message,
                      completedAt: now,
                    },
                  }),
            }
            yield* saveRun(failed)
          }),
        { concurrency: 4, discard: true },
      )
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to settle team runs left by an earlier process", { cause })),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* settleStale

    // Deleting the parent session cancels its live runs and drops its stored run records.
    yield* ctx.event
      .subscribe({ types: ["session.deleted"] })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const sessionID = event.data.sessionID
            const entries = yield* KV.scanAll(ctx.storage, PREFIX, 100)
            const affected: Team.RunState[] = []
            for (const entry of entries) {
              const run = Option.getOrUndefined(decodeState(entry.value))
              if (run === undefined) {
                yield* ctx.storage.remove(entry.key).pipe(Effect.ignore)
                continue
              }
              if (run.sessionID === sessionID) affected.push(run)
            }
            for (const run of affected) {
              const control = controls.get(run.id)
              if (control !== undefined) {
                yield* Deferred.succeed(control.cancel, undefined).pipe(Effect.asVoid)
                // Wait for the run to write its final cancelled state before removing the record.
                yield* Deferred.await(control.done).pipe(Effect.ignore)
              } else if (run.status === "running") {
                yield* cancelPersisted(run, "The parent session was deleted.").pipe(Effect.ignore)
              }
              yield* ctx.storage.remove(PREFIX + run.id).pipe(Effect.ignore)
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to clean up team runs on session deletion", { sessionID: event.data.sessionID, cause }),
            ),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})
