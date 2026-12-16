import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Ref } from "effect"
import * as TeamEngine from "@opencode/core/team/engine"
import * as Team from "@opencode/core/team/schema"
import { renderRun, renderSummary } from "@opencode/core/team/format"
import { it } from "./lib/effect"

const request = (overrides: Partial<TeamEngine.RunRequest> = {}): TeamEngine.RunRequest => ({
  id: "team_test",
  mode: "best_of_n",
  sessionID: "ses_parent",
  prompt: "Solve it",
  boot: "boot",
  workers: [
    { name: "a", agent: "general" },
    { name: "b", agent: "general" },
  ],
  concurrency: 2,
  timeoutMs: 1_000,
  maxRounds: 1,
  ...overrides,
})

const initial = (req: TeamEngine.RunRequest) => TeamEngine.initialState(req, 100)

const ports = (runSubagent: TeamEngine.Ports["runSubagent"]) => {
  const states: Team.RunState[] = []
  const stopped: string[] = []
  return {
    states,
    stopped,
    value: {
      persist: (state: Team.RunState) =>
        Effect.sync(() => {
          states.push(state)
        }),
      stopSession: (sessionID: string) =>
        Effect.sync(() => {
          stopped.push(sessionID)
        }),
      runSubagent,
    } satisfies TeamEngine.Ports,
  }
}

describe("team engine", () => {
  it.live("best_of_n without a judge selects the first successful candidate", () =>
    Effect.gen(function* () {
      const req = request()
      const recorder = ports((input) =>
        Effect.gen(function* () {
          yield* input.onSession("ses_" + input.name)
          return "answer from " + input.name
        }),
      )
      const state = yield* TeamEngine.run(req, initial(req), Effect.never, recorder.value)
      expect(state.status).toBe("completed")
      expect(state.selected).toEqual({
        worker: "a",
        reason: "No judge configured; the first successful worker was selected.",
      })
      expect(state.result).toBe("answer from a")
      expect(state.workers.map((worker) => worker.status)).toEqual(["completed", "completed"])
      expect(state.workers.every((worker) => worker.sessionID !== undefined)).toBe(true)
      expect(renderRun(state)).toContain("answer from a")
      expect(TeamEngine.summarize(state).selected?.worker).toBe("a")
    }),
  )

  it.live("a judge picks the winner and the synthesizer merges outputs", () =>
    Effect.gen(function* () {
      const req = request({ mode: "team", judge: { agent: "judge" }, synthesizer: { agent: "synth" } })
      const recorder = ports((input) => {
        if (input.kind === "worker") return Effect.succeed("output-" + input.name)
        if (input.kind === "judge")
          return Effect.succeed('Sure:\n```json\n{"winner":"b","reason":"clearer"}\n```')
        return Effect.succeed("merged answer")
      })
      const state = yield* TeamEngine.run(req, initial(req), Effect.never, recorder.value)
      expect(state.status).toBe("completed")
      expect(state.judge?.status).toBe("completed")
      expect(state.judge?.winner).toBe("b")
      expect(state.selected).toEqual({ worker: "b", reason: "clearer" })
      expect(state.synthesizer?.status).toBe("completed")
      expect(state.result).toBe("merged answer")
    }),
  )

  it.live("a judge naming an unknown worker fails the judge and leaves no selection", () =>
    Effect.gen(function* () {
      const req = request({ workers: [{ name: "a", agent: "general" }], judge: { agent: "judge" } })
      const recorder = ports((input) =>
        Effect.succeed(input.kind === "judge" ? '{"winner":"nope","reason":"x"}' : "ok"),
      )
      const state = yield* TeamEngine.run(req, initial(req), Effect.never, recorder.value)
      expect(state.status).toBe("partial")
      expect(state.judge?.status).toBe("failed")
      expect(state.judge?.error).toContain("unknown or failed worker")
      expect(state.selected).toBeUndefined()
    }),
  )

  it.live("failed workers retry in a later wave and concurrency stays bounded", () =>
    Effect.gen(function* () {
      const req = request({
        mode: "team",
        workers: [
          { name: "a", agent: "general" },
          { name: "b", agent: "general" },
          { name: "c", agent: "general" },
        ],
        concurrency: 2,
        maxRounds: 2,
      })
      const active = yield* Ref.make(0)
      const peak = yield* Ref.make(0)
      const attempts = yield* Ref.make<Record<string, number>>({})
      const recorder = ports((input) =>
        Effect.gen(function* () {
          const running = yield* Ref.updateAndGet(active, (n) => n + 1)
          yield* Ref.update(peak, (n) => Math.max(n, running))
          const count = yield* Ref.updateAndGet(attempts, (map) => ({
            ...map,
            [input.name]: (map[input.name] ?? 0) + 1,
          }))
          yield* Effect.sleep("5 millis")
          yield* Ref.update(active, (n) => n - 1)
          if (input.name === "a" && count[input.name] === 1) {
            return yield* new TeamEngine.SubagentError({ message: "flaky" })
          }
          return "done-" + input.name
        }),
      )
      const state = yield* TeamEngine.run(req, initial(req), Effect.never, recorder.value)
      expect(state.status).toBe("completed")
      expect(state.workers.map((worker) => worker.status)).toEqual(["completed", "completed", "completed"])
      expect(state.workers[0]!.rounds).toBe(2)
      expect(state.workers[1]!.rounds).toBe(1)
      expect(yield* Ref.get(peak)).toBeLessThanOrEqual(2)
      expect(yield* Ref.get(attempts)).toEqual({ a: 2, b: 1, c: 1 })
    }),
  )

  it.live("a worker that fails every wave leaves the run partial", () =>
    Effect.gen(function* () {
      const req = request({
        mode: "team",
        workers: [
          { name: "good", agent: "general" },
          { name: "bad", agent: "general" },
        ],
        maxRounds: 2,
      })
      const recorder = ports((input) =>
        input.name === "bad"
          ? Effect.fail(new TeamEngine.SubagentError({ message: "boom" }))
          : Effect.succeed("fine"),
      )
      const state = yield* TeamEngine.run(req, initial(req), Effect.never, recorder.value)
      expect(state.status).toBe("partial")
      expect(state.workers[0]!.status).toBe("completed")
      expect(state.workers[1]!.status).toBe("failed")
      expect(state.workers[1]!.error).toBe("boom")
      expect(state.workers[1]!.rounds).toBe(2)
      expect(state.error).toBeUndefined()
    }),
  )

  it.live("a timed-out worker is marked timed_out and an all-timeout run fails", () =>
    Effect.gen(function* () {
      const req = request({
        workers: [{ name: "slow", agent: "general" }],
        timeoutMs: 20,
      })
      const recorder = ports(() => Effect.never)
      const state = yield* TeamEngine.run(req, initial(req), Effect.never, recorder.value)
      expect(state.workers[0]!.status).toBe("timed_out")
      expect(state.workers[0]!.error).toBe("Timed out after 20ms.")
      expect(state.status).toBe("failed")
      expect(state.error).toBe("No worker completed successfully.")
      expect(state.judge).toBeUndefined()
    }),
  )

  it.live("cancellation interrupts running workers, stops their sessions and reports cancelled", () =>
    Effect.gen(function* () {
      const req = request({
        mode: "team",
        workers: [{ name: "a", agent: "general" }],
        judge: { agent: "judge" },
      })
      const started = yield* Deferred.make<void>()
      const cancel = yield* Deferred.make<void>()
      const recorder = ports((input) =>
        Effect.gen(function* () {
          yield* input.onSession("ses_" + input.kind)
          yield* Deferred.succeed(started, undefined).pipe(Effect.ignore)
          return yield* Effect.never
        }).pipe(Effect.orDie),
      )
      const fiber = yield* Effect.forkChild(TeamEngine.run(req, initial(req), Deferred.await(cancel), recorder.value))
      yield* Deferred.await(started)
      yield* Deferred.succeed(cancel, undefined)
      const state = yield* Fiber.join(fiber)
      expect(state.status).toBe("cancelled")
      expect(state.error).toBe("Cancelled.")
      expect(state.workers[0]!.status).toBe("cancelled")
      expect(state.judge?.status).toBe("cancelled")
      expect(recorder.stopped).toContain("ses_worker")
    }),
  )

  it.live("parseJudgeVerdict handles plain, fenced and invalid answers", () =>
    Effect.sync(() => {
      expect(TeamEngine.parseJudgeVerdict('{"winner":"a","reason":"ok"}')).toEqual({ winner: "a", reason: "ok" })
      expect(TeamEngine.parseJudgeVerdict('prefix {"winner":"b"} suffix')).toEqual({ winner: "b" })
      expect(TeamEngine.parseJudgeVerdict("no json here")).toBeUndefined()
      expect(TeamEngine.parseJudgeVerdict('{"reason":"missing winner"}')).toBeUndefined()
    }),
  )

  it.live("status output and summary render without leaking unchecked candidates", () =>
    Effect.sync(() => {
      const req = request()
      const state = TeamEngine.initialState(req, 10)
      const out = TeamEngine.statusOutput([state], state)
      expect(out.runs).toHaveLength(1)
      expect(String(out.run?.id)).toBe("team_test")
      expect(renderSummary(out.runs[0]!)).toContain("team_test")
      expect(renderRun(state)).toContain("queued")
    }),
  )
})
