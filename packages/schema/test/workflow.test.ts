import { expect, test } from "bun:test"
import { Option, Result, Schema } from "effect"
import { Workflow } from "../src/workflow.js"

const decodeSpec = Schema.decodeUnknownResult(Workflow.Spec)
const encodeSpec = Schema.encodeSync(Workflow.Spec)
const decodeCondition = Schema.decodeUnknownSync(Workflow.Condition)
const decodeRun = Schema.decodeUnknownResult(Workflow.RunInfo)

const spec = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ steps, ...extra })
const sid = (value: string) => Workflow.StepID.make(value)

test("workflow specs decode, round-trip and omit absent fields", () => {
  const input: typeof Workflow.Spec.Encoded = {
    description: "Ship it",
    maxConcurrency: 2,
    timeout: "10 minutes",
    steps: [
      {
        id: "build",
        action: { type: "shell", command: "echo {{args}}" },
      },
      {
        id: "test",
        action: { type: "prompt", prompt: "Run tests for {{steps.build.output}}", model: "provider/model#low" },
        when: {
          type: "all",
          conditions: [
            { type: "step", step: "build", status: "succeeded", output: { contains: "ok", matches: "^ok" } },
            { type: "not", condition: { type: "step", step: "build", status: "failed" } },
          ],
        },
        retries: { attempts: 3, delay: "5 seconds", backoff: "exponential" },
        timeout: "1 minute",
      },
    ],
  }
  const decoded = Result.getOrThrow(decodeSpec(input))
  expect(String(decoded.steps[0]!.id)).toBe("build")
  expect(decoded.steps[1]!.needs).toBeUndefined()
  const encoded = encodeSpec(decoded)
  expect(encoded).toEqual(input)
  expect(encoded.steps[0]).not.toHaveProperty("needs")
})

test("workflow schema rejects malformed actions, limits and durations", () => {
  for (const bad of [
    { steps: [] },
    { steps: [{ id: "bad id", action: { type: "shell", command: "ls" } }] },
    { steps: [{ id: "a", action: { type: "prompt", prompt: "x", model: "no-slash" } }] },
    { steps: [{ id: "a", action: { type: "unknown" } }] },
    { maxConcurrency: 0, steps: [{ id: "a", action: { type: "shell", command: "ls" } }] },
    { maxConcurrency: 33, steps: [{ id: "a", action: { type: "shell", command: "ls" } }] },
    {
      steps: [{ id: "a", action: { type: "shell", command: "ls" }, retries: { attempts: 11 } }],
    },
    {
      steps: [
        {
          id: "a",
          action: { type: "shell", command: "ls" },
          when: { type: "all", conditions: [] },
        },
      ],
    },
  ])
    expect(Result.isFailure(decodeSpec(bad))).toBe(true)
})

test("recursive conditions decode with branded step ids and evaluate over results", () => {
  const condition = decodeCondition({
    type: "any",
    conditions: [
      { type: "step", step: "a", status: "succeeded", output: { equals: { ready: true } } },
      { type: "not", condition: { type: "step", step: "b", output: { matches: "^warn" } } },
    ],
  })
  const results = new Map<Workflow.StepID, { status: Workflow.StepStatus; output?: string }>([
    [sid("a"), { status: "succeeded", output: '{"ready":true}' }],
    [sid("b"), { status: "failed", output: "warning: boom" }],
  ])
  expect(Workflow.evaluateCondition(condition, results)).toBe(true)
  results.set(sid("a"), { status: "succeeded", output: '{"ready":false}' })
  results.set(sid("b"), { status: "succeeded", output: "warn: soft" })
  expect(Workflow.evaluateCondition(condition, results)).toBe(false)
  expect(
    Workflow.evaluateCondition(decodeCondition({ type: "step", step: "a", output: { equals: "nope" } }), results),
  ).toBe(false)
  expect(
    Workflow.evaluateCondition(
      { type: "step", step: "a" as Workflow.StepID, status: "succeeded", output: { equals: "nope" } },
      results,
    ),
  ).toBe(false)
})

test("template rendering expands args, step outputs and statuses", () => {
  const steps = new Map<Workflow.StepID, { status: Workflow.StepStatus; output?: string }>([
    [sid("build"), { status: "succeeded", output: "artifact.tgz" }],
  ])
  expect(
    Workflow.renderTemplate("deploy {{ args }} from {{steps.build.output}} ({{steps.build.status}}) {{steps.missing.output}}", {
      args: { env: "prod" },
      steps,
    }),
  ).toBe('deploy {"env":"prod"} from artifact.tgz (succeeded) ')
  expect(Workflow.renderTemplate("{{args}}", { args: "raw", steps })).toBe("raw")
  expect(Workflow.renderTemplate("{{args}}", { steps })).toBe("")
})

test("validation builds sequential and parallel layers in declaration order", () => {
  const decoded = Result.getOrThrow(
    decodeSpec(
      spec([
        { id: "a", action: { type: "shell", command: "a" } },
        { id: "b", needs: ["a"], action: { type: "shell", command: "b" } },
        { id: "c", needs: [], action: { type: "shell", command: "c" } },
        { id: "d", needs: ["b", "c"], action: { type: "shell", command: "d" } },
      ], { maxConcurrency: 2, timeout: "2 minutes" }),
    ),
  )
  const validation = Workflow.validate("release", decoded)
  if (!validation.ok) throw new Error(JSON.stringify(validation.issues))
  expect(validation.plan.layers.map((layer) => layer.map(String))).toEqual([["a", "c"], ["b"], ["d"]])
  expect([...validation.plan.dependencies.get(sid("d"))!].map(String).sort()).toEqual(["b", "c"])
  expect([...validation.plan.transitive.get(sid("d"))!].map(String).sort()).toEqual(["a", "b", "c"])
  expect(validation.plan.maxConcurrency).toBe(2)
  expect(validation.plan.timeoutMs).toBe(120_000)

  const implicit = Result.getOrThrow(
    decodeSpec(
      spec([
        { id: "first", action: { type: "shell", command: "first" } },
        { id: "second", action: { type: "shell", command: "second" } },
        { id: "third", needs: ["first"], action: { type: "shell", command: "third" } },
      ]),
    ),
  )
  const implicitValidation = Workflow.validate("implicit", implicit)
  if (!implicitValidation.ok) throw new Error(JSON.stringify(implicitValidation.issues))
  expect([...implicitValidation.plan.dependencies.get(sid("second"))!].map(String)).toEqual(["first"])
  expect(implicitValidation.plan.layers.map((layer) => layer.map(String))).toEqual([["first"], ["second", "third"]])
})

test("validation reports dependency, template, condition and duration problems", () => {
  const invalid = Result.getOrThrow(
    decodeSpec(
      spec(
        [
          { id: "a", action: { type: "shell", command: "a" } },
          { id: "b", needs: ["a", "missing"], action: { type: "shell", command: "b" } },
          { id: "c", needs: ["c"], action: { type: "shell", command: "c" } },
          { id: "d", needs: ["a", "b"], action: { type: "shell", command: "d" } },
          { id: "e", depends: [], needs: ["d"], action: { type: "shell", command: "e" } },
        ],
        { timeout: "soon" },
      ),
    ),
  )
  const validation = Workflow.validate("bad", invalid)
  expect(validation.ok).toBe(false)
  if (validation.ok) return
  const messages = validation.issues.map((issue) => issue.message)
  expect(messages).toContain('Step "b" depends on unknown step "missing"')
  expect(messages).toContain('Step "c" cannot depend on itself')
  expect(messages.some((message) => message.includes("Invalid duration"))).toBe(true)

  const illegal = Result.getOrThrow(
    decodeSpec(
      spec([
        { id: "a", action: { type: "shell", command: "echo {{steps.ghost.output}}" } },
        {
          id: "b",
          needs: ["a"],
          action: { type: "prompt", prompt: "   " },
          when: { type: "step", step: "late" },
          retries: { attempts: 2, delay: "bad" },
        },
        {
          id: "late",
          needs: [],
          action: { type: "shell", command: "true" },
          when: { type: "step", step: "b", output: { matches: "[" } },
        },
      ]),
    ),
  )
  const illegalValidation = Workflow.validate("bad2", illegal)
  expect(illegalValidation.ok).toBe(false)
  if (illegalValidation.ok) return
  const illegalMessages = illegalValidation.issues.map((issue) => issue.message)
  expect(illegalMessages.some((message) => message.includes("not a dependency"))).toBe(true)
  expect(illegalMessages.some((message) => message.includes("unknown step"))).toBe(true)
  expect(illegalMessages).toContain("Prompt cannot be empty")
  expect(illegalMessages.some((message) => message.includes("Invalid duration"))).toBe(true)
  expect(illegalMessages.some((message) => message.includes("Invalid output regex"))).toBe(true)

  const duplicate = Result.getOrThrow(
    decodeSpec(
      spec([
        { id: "dup", action: { type: "shell", command: "x" } },
        { id: "dup", action: { type: "shell", command: "y" } },
      ]),
    ),
  )
  const duplicateValidation = Workflow.validate("duplicate", duplicate)
  expect(duplicateValidation.ok).toBe(false)
  if (!duplicateValidation.ok) expect(duplicateValidation.issues[0]!.message).toContain("Duplicate step id")
})

test("validation detects cycles and enforces name and step limits", () => {
  const cycle = Result.getOrThrow(
    decodeSpec(
      spec([
        { id: "a", needs: ["b"], action: { type: "shell", command: "a" } },
        { id: "b", needs: ["a"], action: { type: "shell", command: "b" } },
      ]),
    ),
  )
  const cycleValidation = Workflow.validate("cycle", cycle)
  expect(cycleValidation.ok).toBe(false)
  if (!cycleValidation.ok) expect(cycleValidation.issues[0]!.message).toContain("dependency cycle")

  const one = Result.getOrThrow(decodeSpec(spec([{ id: "a", action: { type: "shell", command: "a" } }])))
  const badName = Workflow.validate("-bad name", one)
  expect(badName.ok).toBe(false)
  if (!badName.ok) expect(badName.issues[0]!.message).toContain("Workflow name")

  const tooMany = Result.getOrThrow(
    decodeSpec({
      steps: Array.from({ length: Workflow.MAX_STEPS + 1 }, (_, index) => ({
        id: "s" + index,
        needs: [],
        action: { type: "shell", command: "true" },
      })),
    }),
  )
  const manyValidation = Workflow.validate("many", tooMany)
  expect(manyValidation.ok).toBe(false)
  if (!manyValidation.ok) expect(manyValidation.issues[0]!.message).toContain("at most")
})

test("run records decode and encode without leaking storage fields", () => {
  const run: typeof Workflow.RunInfo.Encoded = {
    id: "wf_123",
    workflow: "release",
    owner: "ses_owner",
    directory: "/project",
    args: { env: "prod" },
    status: "succeeded",
    steps: [
      {
        id: "build",
        status: "succeeded",
        attempts: 1,
        output: "ok",
        sessionID: "ses_child",
        time: { started: 1, finished: 2 },
      },
    ],
    time: { created: 1, started: 1, finished: 2 },
  }
  const decoded = Result.getOrThrow(decodeRun(run))
  expect(String(decoded.id)).toBe("wf_123")
  expect(decoded.steps[0]!.id).toBe("build" as Workflow.StepID)
  expect(Schema.encodeSync(Workflow.RunInfo)(decoded)).toEqual(run)
  expect(Schema.decodeUnknownResult(Workflow.StoredRun)({ ...run, boot: "boot_1" })).toSatisfy(Result.isSuccess)
  expect(Schema.decodeUnknownResult(Workflow.StoredRun)(run)).toSatisfy(Result.isFailure)
  expect(String(Workflow.RunID.create())).toStartWith("wf_")
})

test("workflow duration helper matches automation durations", () => {
  expect(Option.getOrUndefined(Workflow.durationMillis("5 minutes"))).toBe(300_000)
  expect(Option.isNone(Workflow.durationMillis("nope"))).toBe(true)
})
