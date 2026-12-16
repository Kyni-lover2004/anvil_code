import { expect, test } from "bun:test"
import { Result, Schema } from "effect"
import { Agent } from "../src/agent.js"
import { Automation } from "../src/automation.js"

test("subagent targets accept an optional model and leave the old shape unchanged", () => {
  const helper = Agent.ID.make("helper")
  const decode = Schema.decodeUnknownSync(Automation.Target)
  const encode = Schema.encodeSync(Automation.Target)
  expect(decode({ subagent: helper, model: "provider/model#low" })).toStrictEqual({
    subagent: helper,
    model: "provider/model#low",
  })
  expect(decode({ subagent: helper, model: "openrouter/openai/gpt-5#high" })).toStrictEqual({
    subagent: helper,
    model: "openrouter/openai/gpt-5#high",
  })
  expect(decode({ subagent: helper })).toStrictEqual({ subagent: helper })
  expect(encode({ subagent: helper, model: undefined })).toStrictEqual({ subagent: helper })

  const rejected = Schema.decodeUnknownResult(Automation.Target)
  for (const model of ["", "model", "provider/", "/model", "provider/model#", "provider/model#x#y", "pro#vider/model"])
    expect(Result.isFailure(rejected({ subagent: helper, model }))).toBe(true)
  expect(Result.isFailure(rejected({ session: "ses_other", model: "provider/model" }))).toBe(true)
})

test("event triggers round-trip producer arguments and omit absent ones", () => {
  const event = { type: "event", server: "ci", event: "build.changed" } as const
  const encode = Schema.encodeSync(Automation.Trigger)
  const decode = Schema.decodeUnknownSync(Automation.Trigger)
  expect(encode({ ...event, args: undefined })).toStrictEqual(event)
  const filtered = { ...event, args: { build: 7 } }
  expect(encode(decode(filtered))).toStrictEqual(filtered)
})

test("code results independently keep JSON state, stop, or hand off one prompt", () => {
  for (const value of [
    null,
    {},
    { state: null },
    { done: true },
    { send: { prompt: "ready" } },
    {
      state: { nested: [1, "two"] },
      done: false,
      send: { prompt: "triage", to: { subagent: Agent.ID.make("reviewer"), model: "provider/model#low" } },
    },
  ])
    expect(Result.getOrThrow(Automation.decodeCodeResult(value))).toEqual(value)
})

test("code results reject unsupported destinations and malformed sends instead of stripping keys", () => {
  for (const send of [
    null,
    [],
    [{ prompt: "one" }, { prompt: "two" }],
    {},
    { prompt: "" },
    { prompt: " \n " },
    { prompt: "x", session: "ses_other" },
    { prompt: "x", to: {} },
    { prompt: "x", to: { session: "ses_other" } },
    { prompt: "x", to: { subagent: "helper", session: "ses_other" } },
    { prompt: "x", to: { subagent: "helper", model: "" } },
    { prompt: "x", to: { subagent: "" } },
    { prompt: "x", to: { newSession: true } },
  ])
    expect(Result.isFailure(Automation.decodeCodeResult({ state: 1, done: true, send }))).toBe(true)
  expect(Result.isFailure(Automation.decodeCodeResult({ done: "yes", send: { prompt: "x" } }))).toBe(true)
})

test("budgets and policies validate limits and escalation order", () => {
  const budget = Schema.decodeUnknownResult(Automation.Budget)
  expect(Result.isSuccess(budget({ usd: 2.5, runs: 10, period: "day" }))).toBe(true)
  expect(Result.isSuccess(budget({ tokens: 0 }))).toBe(true)
  for (const invalid of [{}, { usd: -1 }, { runs: 1.5 }, { period: "hour", runs: 1 }, { usd: Number.NaN }])
    expect(Result.isFailure(budget(invalid))).toBe(true)

  const policy = Schema.decodeUnknownResult(Automation.Policy)
  expect(Result.isSuccess(policy({ maxFailures: 3 }))).toBe(true)
  expect(
    Result.isSuccess(
      policy({
        escalation: [
          { after: 1, model: "provider/fast" },
          { after: 2, model: "provider/strong#high" },
        ],
      }),
    ),
  ).toBe(true)
  for (const invalid of [
    {},
    { maxFailures: 0 },
    { escalation: [{ after: 0, model: "provider/fast" }] },
    { escalation: [{ after: 1, model: "model" }] },
    {
      escalation: [
        { after: 2, model: "provider/fast" },
        { after: 2, model: "provider/strong" },
      ],
    },
  ])
    expect(Result.isFailure(policy(invalid))).toBe(true)
})
