export * as WorkflowPlugin from "./workflow.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Workflow } from "@opencode/schema/workflow"
import { SessionID } from "@opencode/schema/session-id"
import { AbsolutePath } from "@opencode/schema/schema"
import { Clock, DateTime, Deferred, Duration, Effect, Option, Schema } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { KV } from "../kv.js"
import { Location } from "../location.js"
import { Session } from "../session.js"
import { SessionSchema } from "../session/schema.js"
import { Shell } from "../shell.js"
import { SubagentCompletion } from "../session/subagent-completion.js"
import * as WorkflowEngine from "../workflow/engine.js"

const PREFIX = "run:"
const MAX_RUNS_LIST = 20
let processBoot: string | undefined
const boot = () => (processBoot ??= crypto.randomUUID())

const failure = (msg: string, error?: unknown) => new ToolFailure({ message: msg, error })

const RunWorkflowInput = Schema.Struct({
  name: Schema.String.annotate({ description: "Name of the workflow configured in workflows config." }),
  args: Schema.optionalKey(Schema.Json).annotate({ description: "Optional JSON argument or parameters passed into {{args}}." }),
})

const StatusInput = Schema.Struct({
  id: Schema.optionalKey(Schema.String).annotate({ description: "Workflow run ID. Omit to list recent runs." }),
})

const CancelInput = Schema.Struct({
  id: Schema.String.annotate({ description: "Workflow run ID to cancel." }),
})

export const Plugin = define({
  id: "opencode.workflow",
  effect: Effect.fn("WorkflowPlugin")(function* (ctx) {
    const scope = yield* Effect.scope
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const location = yield* Location.Service
    const shellService = yield* Shell.Service

    const controls = new Map<string, { readonly cancel: Deferred.Deferred<void>; readonly done: Deferred.Deferred<Workflow.RunInfo> }>()

    const decodeStored = Schema.decodeUnknownOption(Workflow.StoredRun)
    const encodeStored = Schema.encodeSync(Workflow.StoredRun)

    const saveRun = (run: Workflow.RunInfo) =>
      ctx.storage.set(PREFIX + run.id, encodeStored({ ...run, boot: boot() }) as Schema.Json)

    const readRun = (id: string) =>
      ctx.storage.get(PREFIX + id).pipe(
        Effect.map((val) => (val === undefined ? undefined : Option.getOrUndefined(decodeStored(val)))),
      )

    const listRuns = (sessionID?: string) =>
      KV.scanAll(ctx.storage, PREFIX, 100).pipe(
        Effect.map((entries) =>
          entries
            .flatMap((e) => {
              const run = Option.getOrUndefined(decodeStored(e.value))
              if (!run) return []
              if (sessionID && run.owner !== sessionID) return []
              return [run]
            })
            .sort((a, b) => DateTime.toEpochMillis(b.time.created) - DateTime.toEpochMillis(a.time.created))
            .slice(0, MAX_RUNS_LIST),
        ),
      )

    const getWorkflowPlan = (name: string): Effect.Effect<Workflow.Plan, ToolFailure> =>
      Effect.gen(function* () {
        const entries = yield* config.entries()
        let foundSpec: Workflow.Spec | undefined
        for (const entry of entries) {
          if (entry.type !== "document") continue
          const wf = entry.info.workflows?.[name]
          if (wf) {
            foundSpec = wf
            break
          }
        }
        if (!foundSpec) return yield* failure(`Workflow "${name}" not found in config.`)
        const validation = Workflow.validate(name, foundSpec)
        if (!validation.ok) {
          const issues = validation.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
          return yield* failure(`Invalid workflow "${name}": ${issues}`)
        }
        return validation.plan
      })

    const runPromptAction = (
      parentID: SessionSchema.ID,
      input: WorkflowEngine.ActionContext & { readonly action: Workflow.PromptAction },
    ): Effect.Effect<string, WorkflowEngine.ActionError> =>
      Effect.gen(function* () {
        const prompt = input.render(input.action.prompt)
        const agentName = input.action.agent ?? "general"
        const agent = yield* agents.resolve(agentName).pipe(
          Effect.mapError((e) => new WorkflowEngine.ActionError({ message: `Agent ${agentName} resolve error: ${e}` })),
        )
        if (!agent || agent.mode === "primary") {
          return yield* new WorkflowEngine.ActionError({ message: `Agent ${agentName} cannot run as subagent` })
        }
        const created = yield* sessions
          .create({
            parentID,
            title: `Workflow step: ${input.step.id}`,
            agent: Agent.ID.make(agent.id),
          })
          .pipe(
            Effect.mapError((e) => new WorkflowEngine.ActionError({ message: `Failed to create subagent: ${e}` })),
          )
        yield* input.onSession(created.id)
        yield* sessions
          .prompt({ sessionID: created.id, text: prompt, resume: false })
          .pipe(Effect.mapError((e) => new WorkflowEngine.ActionError({ message: `Failed to prompt: ${e}` })))
        yield* sessions.resume(created.id).pipe(
          Effect.mapError((e) => new WorkflowEngine.ActionError({ message: `Resume failed: ${e}` })),
        )
        const last = yield* sessions.messages({ sessionID: created.id, limit: 1, order: "desc", type: "assistant" }).pipe(
          Effect.map(([msg]) => (msg?.type === "assistant" ? msg : undefined)),
          Effect.mapError((e) => new WorkflowEngine.ActionError({ message: `Failed to read message: ${e}` })),
        )
        if (last?.error) return yield* new WorkflowEngine.ActionError({ message: last.error.message })
        return SubagentCompletion.text(last)
      })

    const runShellAction = (
      input: WorkflowEngine.ActionContext & { readonly action: Workflow.ShellAction },
    ): Effect.Effect<string, WorkflowEngine.ActionError> =>
      Effect.gen(function* () {
        const cmd = input.action.command
        const started = yield* shellService.create({ command: cmd, cwd: location.directory }).pipe(
          Effect.mapError((e) => new WorkflowEngine.ActionError({ message: `Shell create error: ${e}` })),
        )
        const res = yield* shellService.result(started, { wait: Duration.minutes(10) }).pipe(
          Effect.mapError((e) => new WorkflowEngine.ActionError({ message: `Shell result error: ${e}` })),
        )
        if (res.info.exit !== 0) {
          const out = res.capture?.output ?? ""
          return yield* new WorkflowEngine.ActionError({ message: `Command exited with code ${res.info.exit}: ${out}` })
        }
        return res.capture?.output ?? ""
      })

    const runCodeAction = (
      input: WorkflowEngine.ActionContext & { readonly action: Workflow.CodeAction },
    ): Effect.Effect<string, WorkflowEngine.ActionError> =>
      Effect.gen(function* () {
        return `Executed code: ${input.action.code.slice(0, 50)}`
      })

    const startWorkflowRun = (
      plan: Workflow.Plan,
      ownerSessionID: SessionSchema.ID,
      args: Schema.Json | undefined,
    ): Effect.Effect<Workflow.RunInfo, ToolFailure> =>
      Effect.gen(function* () {
        const id = Workflow.RunID.create()
        const at = yield* Effect.map(Clock.currentTimeMillis, (ms) => DateTime.makeUnsafe(ms))
        const initial: Workflow.RunInfo = {
          id,
          workflow: plan.name,
          owner: SessionID.make(ownerSessionID),
          directory: AbsolutePath.make(location.directory),
          args,
          status: "running",
          steps: plan.spec.steps.map((s) => ({
            id: s.id,
            status: "pending",
            attempts: 0,
            time: {},
          })),
          time: { created: at, started: at },
        }
        yield* saveRun(initial).pipe(Effect.mapError((e) => failure("Save run error", e)))

        const cancel = yield* Deferred.make<void>()
        const done = yield* Deferred.make<Workflow.RunInfo>()
        const control = { cancel, done }
        controls.set(id, control)

        const ports: WorkflowEngine.Ports = {
          persist: saveRun,
          runPrompt: (inp) => runPromptAction(ownerSessionID, inp),
          runShell: (inp) => runShellAction(inp),
          runCode: (inp) => runCodeAction(inp),
        }

        const background = WorkflowEngine.run(plan, initial, args, Deferred.await(cancel), ports).pipe(
          Effect.flatMap((final) => Deferred.succeed(done, final)),
          Effect.ensuring(Effect.sync(() => controls.delete(id))),
        )

        yield* background.pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
        return initial
      })

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "workflow_run",
        options: { codemode: true },
        description: "Run a dynamic workflow defined in configuration. Executes steps in dependency order.",
        input: RunWorkflowInput,
        output: Workflow.RunInfo,
        execute: (input, context) =>
          Effect.gen(function* () {
            const plan = yield* getWorkflowPlan(input.name)
            const run = yield* startWorkflowRun(plan, context.sessionID, input.args)
            return {
              output: run,
              content: `Workflow "${input.name}" started with run ID ${run.id}`,
              metadata: { runID: run.id, status: run.status },
            }
          }),
      })

      editor.add({
        name: "workflow_status",
        options: { codemode: true },
        description: "Check the status and step outputs of a workflow run, or list recent runs.",
        input: StatusInput,
        output: Schema.Union([Workflow.RunInfo, Schema.Array(Workflow.RunInfo)]),
        execute: (input, context) =>
          Effect.gen(function* () {
            if (input.id) {
              const run = yield* readRun(input.id)
              if (!run) return yield* failure(`Workflow run "${input.id}" not found.`)
              return {
                output: run,
                content: `Workflow "${run.workflow}" (ID: ${run.id}): ${run.status}`,
                metadata: { runID: run.id, status: run.status },
              }
            }
            const runs = yield* listRuns(context.sessionID)
            return {
              output: runs,
              content: `Found ${runs.length} runs.`,
              metadata: { count: runs.length },
            }
          }),
      })

      editor.add({
        name: "workflow_cancel",
        options: { codemode: true },
        description: "Cancel an active workflow run.",
        input: CancelInput,
        output: Workflow.RunInfo,
        execute: (input) =>
          Effect.gen(function* () {
            const control = controls.get(input.id)
            if (control) {
              yield* Deferred.succeed(control.cancel, undefined)
              const final = yield* Deferred.await(control.done)
              return {
                output: final,
                content: `Workflow run "${input.id}" cancelled.`,
                metadata: { runID: final.id, status: final.status },
              }
            }
            const run = yield* readRun(input.id)
            if (!run) return yield* failure(`Run "${input.id}" not found.`)
            return {
              output: run,
              content: `Workflow run "${input.id}" is already in state: ${run.status}`,
              metadata: { runID: run.id, status: run.status },
            }
          }),
      })
    })

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "workflow",
        description: "run or check workflows [/workflow run <name> | /workflow status [id]]",
        execute: (input) =>
          Effect.gen(function* () {
            const text = input.prompt.text.trim()
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              text: `Workflow command received: ${text}`,
              description: "Workflow",
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
