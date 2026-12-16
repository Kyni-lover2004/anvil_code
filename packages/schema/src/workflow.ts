export * as Workflow from "./workflow.js"

import { Duration, Option, Schema } from "effect"
import { ascending } from "./identifier.js"
import { AbsolutePath, DateTimeUtcFromMillis, NonNegativeInt, optional, statics } from "./schema.js"
import { SessionID } from "./session-id.js"

export const MAX_STEPS = 100
export const MAX_CONCURRENCY = 32
export const DEFAULT_MAX_CONCURRENCY = 4
export const MAX_RETRY_ATTEMPTS = 10
export const MAX_OUTPUT_BYTES = 32 * 1024

export const NamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
export const StepIDPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u

export const RunID = Schema.String.check(Schema.isStartingWith("wf_")).pipe(
  Schema.brand("Workflow.RunID"),
  Schema.annotate({ identifier: "Workflow.RunID" }),
  statics((schema) => ({
    create: () => schema.make("wf_" + ascending()),
  })),
)
export type RunID = typeof RunID.Type

export const Name = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(NamePattern),
).pipe(Schema.brand("Workflow.Name"), Schema.annotate({ identifier: "Workflow.Name" }))
export type Name = typeof Name.Type

export const StepID = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(StepIDPattern),
).pipe(Schema.brand("Workflow.StepID"), Schema.annotate({ identifier: "Workflow.StepID" }))
export type StepID = typeof StepID.Type

export const StepStatus = Schema.Literals(["pending", "running", "succeeded", "failed", "skipped", "cancelled"]).annotate({
  identifier: "Workflow.StepStatus",
})
export type StepStatus = typeof StepStatus.Type

export const RunStatus = Schema.Literals(["running", "succeeded", "failed", "cancelled"]).annotate({
  identifier: "Workflow.RunStatus",
})
export type RunStatus = typeof RunStatus.Type

const decodeDuration = Schema.decodeUnknownOption(Schema.DurationFromString)

/** Milliseconds in a duration string, or `None` when it is not one. */
export const durationMillis = (value: string) => decodeDuration(value).pipe(Option.map(Duration.toMillis))

export const DurationString = Schema.String.annotate({
  identifier: "Workflow.Duration",
  description: 'A duration such as "30 seconds", "5 minutes" or "1 hour".',
})
export type DurationString = typeof DurationString.Type

export interface OutputCondition extends Schema.Schema.Type<typeof OutputCondition> {}
export const OutputCondition = Schema.Struct({
  equals: Schema.Json.pipe(optional),
  contains: Schema.String.pipe(optional),
  matches: Schema.String.pipe(optional),
}).annotate({ identifier: "Workflow.OutputCondition" })

export interface StepCondition extends Schema.Schema.Type<typeof StepCondition> {}
export const StepCondition = Schema.Struct({
  type: Schema.tag("step"),
  step: StepID,
  status: StepStatus.pipe(optional),
  output: OutputCondition.pipe(optional),
}).annotate({ identifier: "Workflow.Condition.Step" })

/** Encoded condition tree; `step` stays a plain string on the wire. */
export interface StepConditionInput {
  readonly type: "step"
  readonly step: string
  readonly status?: StepStatus
  readonly output?: OutputCondition
}
export type ConditionInput =
  | StepConditionInput
  | { readonly type: "all"; readonly conditions: ReadonlyArray<ConditionInput> }
  | { readonly type: "any"; readonly conditions: ReadonlyArray<ConditionInput> }
  | { readonly type: "not"; readonly condition: ConditionInput }

export interface AllCondition extends Schema.Schema.Type<typeof AllCondition> {}
export const AllCondition = Schema.Struct({
  type: Schema.tag("all"),
  conditions: Schema.Array(Schema.suspend((): Schema.Codec<Condition, ConditionInput> => Condition)).check(
    Schema.isMinLength(1),
  ),
}).annotate({ identifier: "Workflow.Condition.All" })

export interface AnyCondition extends Schema.Schema.Type<typeof AnyCondition> {}
export const AnyCondition = Schema.Struct({
  type: Schema.tag("any"),
  conditions: Schema.Array(Schema.suspend((): Schema.Codec<Condition, ConditionInput> => Condition)).check(
    Schema.isMinLength(1),
  ),
}).annotate({ identifier: "Workflow.Condition.Any" })

export interface NotCondition extends Schema.Schema.Type<typeof NotCondition> {}
export const NotCondition = Schema.Struct({
  type: Schema.tag("not"),
  condition: Schema.suspend((): Schema.Codec<Condition, ConditionInput> => Condition),
}).annotate({ identifier: "Workflow.Condition.Not" })

export type Condition = StepCondition | AllCondition | AnyCondition | NotCondition
export const Condition: Schema.Codec<Condition, ConditionInput> = Schema.Union([
  StepCondition,
  AllCondition,
  AnyCondition,
  NotCondition,
]).pipe(Schema.toTaggedUnion("type"), Schema.annotate({ identifier: "Workflow.Condition" }))

export interface Retry extends Schema.Schema.Type<typeof Retry> {}
export const Retry = Schema.Struct({
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_RETRY_ATTEMPTS)),
  delay: DurationString.pipe(optional),
  backoff: Schema.Literals(["fixed", "exponential"]).pipe(optional),
}).annotate({ identifier: "Workflow.Retry" })

const modelPattern = /^[^/#]+\/[^#]+(?:#[^#]+)?$/u

export interface PromptAction extends Schema.Schema.Type<typeof PromptAction> {}
export const PromptAction = Schema.Struct({
  type: Schema.tag("prompt"),
  prompt: Schema.String,
  agent: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
  model: Schema.String.check(Schema.isPattern(modelPattern)).pipe(optional),
}).annotate({ identifier: "Workflow.Action.Prompt" })

export interface ShellAction extends Schema.Schema.Type<typeof ShellAction> {}
export const ShellAction = Schema.Struct({
  type: Schema.tag("shell"),
  command: Schema.String,
}).annotate({ identifier: "Workflow.Action.Shell" })

export interface CodeAction extends Schema.Schema.Type<typeof CodeAction> {}
export const CodeAction = Schema.Struct({
  type: Schema.tag("code"),
  code: Schema.String,
  args: Schema.Json.pipe(optional),
}).annotate({ identifier: "Workflow.Action.Code" })

export type Action = PromptAction | ShellAction | CodeAction
export const Action = Schema.Union([PromptAction, ShellAction, CodeAction]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Workflow.Action" }),
)

export interface Step extends Schema.Schema.Type<typeof Step> {}
export const Step = Schema.Struct({
  id: StepID,
  action: Action,
  needs: Schema.Array(StepID).pipe(optional),
  when: Condition.pipe(optional),
  retries: Retry.pipe(optional),
  timeout: DurationString.pipe(optional),
  continueOnError: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Workflow.Step" })

export interface Spec extends Schema.Schema.Type<typeof Spec> {}
export const Spec = Schema.Struct({
  description: Schema.String.pipe(optional),
  maxConcurrency: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(MAX_CONCURRENCY),
  ).pipe(optional),
  timeout: DurationString.pipe(optional),
  steps: Schema.Array(Step).check(Schema.isMinLength(1)).annotate({
    description: "Workflow steps in declaration order. One step without needs depends on the step before it; needs: [] starts immediately.",
  }),
}).annotate({ identifier: "Workflow.Spec" })

export interface Issue {
  readonly path: ReadonlyArray<string>
  readonly message: string
}

export interface StepResultLike {
  readonly status: StepStatus
  readonly output?: string
}
export type StepResults = ReadonlyMap<StepID, StepResultLike>

export interface Plan {
  readonly name: Name
  readonly spec: Spec
  readonly steps: ReadonlyMap<StepID, Step>
  readonly dependencies: ReadonlyMap<StepID, ReadonlySet<StepID>>
  readonly transitive: ReadonlyMap<StepID, ReadonlySet<StepID>>
  readonly layers: ReadonlyArray<ReadonlyArray<StepID>>
  readonly order: ReadonlyArray<StepID>
  readonly maxConcurrency: number
  readonly timeoutMs?: number
  readonly timeout?: DurationString
}

export type Validation =
  | { readonly ok: true; readonly plan: Plan }
  | { readonly ok: false; readonly issues: ReadonlyArray<Issue> }

const templatePattern = /\{\{\s*([^{}]*?)\s*\}\}/gu

/** Validates a workflow and computes its dependency layers and transitive dependencies. */
export function validate(name: string, spec: Spec): Validation {
  const issues: Issue[] = []
  const add = (path: ReadonlyArray<string>, message: string) => {
    issues.push({ path, message })
  }
  if (!NamePattern.test(name)) add(["name"], "Workflow name must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}")
  if (spec.steps.length === 0) add(["steps"], "A workflow needs at least one step")
  if (spec.steps.length > MAX_STEPS) add(["steps"], `A workflow can have at most ${MAX_STEPS} steps`)
  if (spec.maxConcurrency !== undefined && (spec.maxConcurrency < 1 || spec.maxConcurrency > MAX_CONCURRENCY))
    add(["maxConcurrency"], `maxConcurrency must be between 1 and ${MAX_CONCURRENCY}`)
  const checkDuration = (value: DurationString | undefined, path: ReadonlyArray<string>) => {
    if (value === undefined) return undefined
    const ms = durationMillis(value)
    if (Option.isNone(ms)) {
      add(path, `Invalid duration "${value}". Use a duration such as "30 seconds" or "5 minutes".`)
      return undefined
    }
    if (ms.value < 0) {
      add(path, "Duration cannot be negative")
      return undefined
    }
    return ms.value
  }
  const timeoutMs = checkDuration(spec.timeout, ["timeout"])

  const steps = new Map<StepID, Step>()
  let stepIDError = false
  spec.steps.forEach((step, index) => {
    if (!StepIDPattern.test(step.id)) {
      add(["steps", String(index), "id"], "Step id must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}")
      stepIDError = true
      return
    }
    if (steps.has(step.id)) {
      add(["steps", String(index), "id"], `Duplicate step id "${step.id}"`)
      stepIDError = true
      return
    }
    steps.set(step.id, step)
  })
  if (stepIDError) return { ok: false, issues }

  const ids = spec.steps.map((step) => step.id)
  const dependencies = new Map<StepID, Set<StepID>>()
  let dependencyError = false
  spec.steps.forEach((step, index) => {
    const needs = step.needs ?? (index === 0 ? [] : [ids[index - 1]!])
    const deps = new Set<StepID>()
    for (const need of needs) {
      if (need === step.id) {
        add(["steps", String(index), "needs"], `Step "${step.id}" cannot depend on itself`)
        dependencyError = true
        continue
      }
      if (!steps.has(need)) {
        add(["steps", String(index), "needs"], `Step "${step.id}" depends on unknown step "${need}"`)
        dependencyError = true
        continue
      }
      if (deps.has(need)) {
        add(["steps", String(index), "needs"], `Step "${step.id}" lists dependency "${need}" more than once`)
        dependencyError = true
        continue
      }
      deps.add(need)
    }
    dependencies.set(step.id, deps)
  })
  if (dependencyError) return { ok: false, issues }

  // Kahn layering in declaration order; a non-empty remainder is a cycle.
  const dependents = new Map<StepID, StepID[]>(ids.map((id) => [id, []]))
  const indegree = new Map<StepID, number>()
  for (const id of ids) {
    const deps = dependencies.get(id)!
    indegree.set(id, deps.size)
    for (const dep of deps) dependents.get(dep)!.push(id)
  }
  const layers: StepID[][] = []
  const order: StepID[] = []
  let remaining = ids.filter((id) => indegree.get(id) === 0)
  const seen = new Set<StepID>()
  while (remaining.length > 0) {
    const layer = remaining.filter((id) => !seen.has(id))
    if (layer.length === 0) break
    layers.push(layer)
    for (const id of layer) seen.add(id)
    const next: StepID[] = []
    for (const id of layer) {
      order.push(id)
      for (const child of dependents.get(id)!) {
        indegree.set(child, indegree.get(child)! - 1)
        if (indegree.get(child) === 0) next.push(child)
      }
    }
    remaining = next
  }
  if (order.length !== ids.length) {
    const cycle = ids.filter((id) => !seen.has(id))
    add(["steps"], `Workflow steps contain a dependency cycle: ${cycle.join(", ")}`)
    return { ok: false, issues }
  }

  const transitive = new Map<StepID, Set<StepID>>()
  for (const id of order) {
    const all = new Set<StepID>()
    for (const dep of dependencies.get(id)!) {
      all.add(dep)
      for (const ancestor of transitive.get(dep) ?? []) all.add(ancestor)
    }
    transitive.set(id, all)
  }

  const checkTemplate = (template: string, path: ReadonlyArray<string>, ancestors: ReadonlySet<StepID>) => {
    for (const match of template.matchAll(templatePattern)) {
      const expression = match[1]!.trim()
      if (expression === "args") continue
      const stepMatch = /^steps\.([A-Za-z0-9][A-Za-z0-9_-]*)\.(output|status)$/u.exec(expression)
      if (!stepMatch) {
        add(path, `Invalid template expression "{{ ${expression} }}"`)
        continue
      }
      const ref = stepMatch[1] as StepID
      if (!steps.has(ref)) add(path, `Template references unknown step "${ref}"`)
      else if (!ancestors.has(ref)) add(path, `Template references step "${ref}" which is not a dependency`)
    }
    const closed = template.replace(templatePattern, "")
    if (closed.includes("{{")) add(path, "Unclosed template expression")
  }

  const checkCondition = (
    condition: Condition,
    path: ReadonlyArray<string>,
    ancestors: ReadonlySet<StepID>,
    depth: number,
    count: { value: number },
  ) => {
    count.value += 1
    if (depth > 20) {
      add(path, "Condition nesting is too deep")
      return
    }
    if (count.value > 200) {
      add(path, "Condition has too many nodes")
      return
    }
    switch (condition.type) {
      case "step": {
        if (!steps.has(condition.step)) add(path, `Condition references unknown step "${condition.step}"`)
        else if (!ancestors.has(condition.step))
          add(path, `Condition references step "${condition.step}" which is not a dependency`)
        if (condition.output?.matches !== undefined) {
          try {
            new RegExp(condition.output.matches, "u")
          } catch {
            add(path, `Invalid output regex "${condition.output.matches}"`)
          }
        }
        return
      }
      case "all":
      case "any":
        condition.conditions.forEach((child, index) =>
          checkCondition(child, [...path, "conditions", String(index)], ancestors, depth + 1, count),
        )
        return
      case "not":
        checkCondition(condition.condition, [...path, "condition"], ancestors, depth + 1, count)
        return
    }
  }

  spec.steps.forEach((step, index) => {
    const path = ["steps", String(index)]
    const ancestors = transitive.get(step.id)!
    checkDuration(step.timeout, [...path, "timeout"])
    if (step.retries) {
      if (step.retries.attempts < 1 || step.retries.attempts > MAX_RETRY_ATTEMPTS)
        add([...path, "retries", "attempts"], `attempts must be between 1 and ${MAX_RETRY_ATTEMPTS}`)
      checkDuration(step.retries.delay, [...path, "retries", "delay"])
    }
    if (step.when) checkCondition(step.when, [...path, "when"], ancestors, 0, { value: 0 })
    const action = step.action
    if (action.type === "prompt") {
      if (action.prompt.trim().length === 0) add([...path, "action", "prompt"], "Prompt cannot be empty")
      checkTemplate(action.prompt, [...path, "action", "prompt"], ancestors)
    } else if (action.type === "shell") {
      if (action.command.trim().length === 0) add([...path, "action", "command"], "Command cannot be empty")
      checkTemplate(action.command, [...path, "action", "command"], ancestors)
    } else {
      if (action.code.trim().length === 0) add([...path, "action", "code"], "Code cannot be empty")
      checkTemplate(action.code, [...path, "action", "code"], ancestors)
    }
  })
  if (issues.length > 0) return { ok: false, issues }

  return {
    ok: true,
    plan: {
      name: Name.make(name),
      spec: { ...spec, steps: spec.steps.map((step) => ({ ...step, id: StepID.make(step.id) })) },
      steps,
      dependencies,
      transitive,
      layers,
      order,
      maxConcurrency: spec.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
      ...(timeoutMs === undefined ? {} : { timeoutMs, timeout: spec.timeout }),
    },
  }
}

/** Evaluates a condition over the results of already finished steps. */
export function evaluateCondition(condition: Condition, results: StepResults): boolean {
  switch (condition.type) {
    case "step": {
      const result = results.get(condition.step)
      if (!result) return false
      if (condition.status !== undefined && result.status !== condition.status) return false
      if (!condition.output) return true
      if (result.output === undefined) return false
      if (condition.output.contains !== undefined && !result.output.includes(condition.output.contains)) return false
      if (condition.output.matches !== undefined) {
        let pattern: RegExp
        try {
          pattern = new RegExp(condition.output.matches, "u")
        } catch {
          return false
        }
        if (!pattern.test(result.output)) return false
      }
      if (condition.output.equals !== undefined) {
        const expected = condition.output.equals
        if (typeof expected === "string") {
          if (result.output !== expected) return false
        } else {
          let parsed: unknown
          try {
            parsed = JSON.parse(result.output)
          } catch {
            return false
          }
          if (!jsonEqual(parsed, expected)) return false
        }
      }
      return true
    }
    case "all":
      return condition.conditions.every((child) => evaluateCondition(child, results))
    case "any":
      return condition.conditions.some((child) => evaluateCondition(child, results))
    case "not":
      return !evaluateCondition(condition.condition, results)
  }
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => jsonEqual(item, right[index]))
  }
  if (typeof left === "object" && typeof right === "object") {
    const a = left as Record<string, unknown>
    const b = right as Record<string, unknown>
    const keys = Object.keys(a)
    if (keys.length !== Object.keys(b).length) return false
    return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key], b[key]))
  }
  return false
}

export interface TemplateContext {
  readonly args?: Schema.Json
  readonly steps: StepResults
}

/** Expands `{{args}}` and `{{steps.<id>.output|status}}` expressions. */
export function renderTemplate(template: string, context: TemplateContext): string {
  return template.replace(templatePattern, (_, raw: string) => {
    const expression = raw.trim()
    if (expression === "args") {
      const args = context.args
      if (args === undefined) return ""
      return typeof args === "string" ? args : JSON.stringify(args)
    }
    const match = /^steps\.([A-Za-z0-9][A-Za-z0-9_-]*)\.(output|status)$/u.exec(expression)
    if (!match) return ""
    const result = context.steps.get(match[1] as StepID)
    if (!result) return ""
    if (match[2] === "status") return result.status
    return result.output ?? ""
  })
}

export interface StepTime extends Schema.Schema.Type<typeof StepTime> {}
export const StepTime = Schema.Struct({
  started: DateTimeUtcFromMillis.pipe(optional),
  finished: DateTimeUtcFromMillis.pipe(optional),
}).annotate({ identifier: "Workflow.StepTime" })

export interface StepRun extends Schema.Schema.Type<typeof StepRun> {}
export const StepRun = Schema.Struct({
  id: StepID,
  status: StepStatus,
  attempts: NonNegativeInt,
  output: Schema.String.pipe(optional),
  error: Schema.String.pipe(optional),
  sessionID: SessionID.pipe(optional),
  time: StepTime,
}).annotate({ identifier: "Workflow.StepRun" })

export interface RunTime extends Schema.Schema.Type<typeof RunTime> {}
export const RunTime = Schema.Struct({
  created: DateTimeUtcFromMillis,
  started: DateTimeUtcFromMillis.pipe(optional),
  finished: DateTimeUtcFromMillis.pipe(optional),
}).annotate({ identifier: "Workflow.RunTime" })

export interface RunInfo extends Schema.Schema.Type<typeof RunInfo> {}
export const RunInfo = Schema.Struct({
  id: RunID,
  workflow: Name,
  description: Schema.String.pipe(optional),
  owner: SessionID.pipe(optional),
  directory: AbsolutePath,
  args: Schema.Json.pipe(optional),
  status: RunStatus,
  steps: Schema.Array(StepRun),
  error: Schema.String.pipe(optional),
  time: RunTime,
}).annotate({ identifier: "Workflow.RunInfo" })

export interface StoredRun extends Schema.Schema.Type<typeof StoredRun> {}
export const StoredRun = Schema.Struct({
  ...RunInfo.fields,
  boot: Schema.String,
}).annotate({ identifier: "Workflow.StoredRun" })
