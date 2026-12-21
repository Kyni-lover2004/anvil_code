import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Workflow } from "@opencode/schema/workflow"
import { AbsolutePath } from "@opencode/schema/schema"
import * as WorkflowEngine from "@opencode/core/workflow/engine"

describe("workflow engine", () => {
  test("runs steps in dependency order and collects outputs", async () => {
    const spec: Workflow.Spec = {
      steps: [
        { id: "step1" as Workflow.StepID, action: { type: "code", code: "return 42" } },
        { id: "step2" as Workflow.StepID, needs: ["step1" as Workflow.StepID], action: { type: "code", code: "echo {{steps.step1.output}}" } },
      ],
    }
    const validation = Workflow.validate("test-wf", spec)
    expect(validation.ok).toBe(true)
    if (!validation.ok) return

    const initial: Workflow.RunInfo = {
      id: Workflow.RunID.create(),
      workflow: Workflow.Name.make("test-wf"),
      directory: AbsolutePath.make("/tmp"),
      status: "running",
      steps: [
        { id: "step1" as Workflow.StepID, status: "pending", attempts: 0, time: {} },
        { id: "step2" as Workflow.StepID, status: "pending", attempts: 0, time: {} },
      ],
      time: { created: new Date() as any, started: new Date() as any },
    }

    const traces: string[] = []
    const ports: WorkflowEngine.Ports = {
      persist: () => Effect.void,
      runPrompt: () => Effect.succeed("prompt output"),
      runShell: () => Effect.succeed("shell output"),
      runCode: ({ step, render }) =>
        Effect.sync(() => {
          traces.push(step.id)
          if (step.id === "step1") return "value_1"
          return render("got {{steps.step1.output}}")
        }),
    }

    const program = WorkflowEngine.run(validation.plan, initial, undefined, Effect.never, ports)
    const result = await Effect.runPromise(program)

    expect(result.status).toBe("succeeded")
    expect(traces).toEqual(["step1", "step2"])
    const step2 = result.steps.find((s) => s.id === "step2")
    expect(step2?.output).toBe("got value_1")
  })

  test("skips step when condition evaluates to false", async () => {
    const spec: Workflow.Spec = {
      steps: [
        { id: "step1" as Workflow.StepID, action: { type: "code", code: "true" } },
        { id: "step2" as Workflow.StepID, needs: ["step1" as Workflow.StepID], when: Workflow.Condition.make({ type: "step", step: Workflow.StepID.make("step1"), status: "failed" }), action: { type: "code", code: "ignored" } },
      ],
    }
    const validation = Workflow.validate("cond-wf", spec)
    expect(validation.ok).toBe(true)
    if (!validation.ok) return

    const initial: Workflow.RunInfo = {
      id: Workflow.RunID.create(),
      workflow: Workflow.Name.make("cond-wf"),
      directory: AbsolutePath.make("/tmp"),
      status: "running",
      steps: [
        { id: "step1" as Workflow.StepID, status: "pending", attempts: 0, time: {} },
        { id: "step2" as Workflow.StepID, status: "pending", attempts: 0, time: {} },
      ],
      time: { created: new Date() as any, started: new Date() as any },
    }

    const ports: WorkflowEngine.Ports = {
      persist: () => Effect.void,
      runPrompt: () => Effect.succeed(""),
      runShell: () => Effect.succeed(""),
      runCode: () => Effect.succeed("done"),
    }

    const program = WorkflowEngine.run(validation.plan, initial, undefined, Effect.never, ports)
    const result = await Effect.runPromise(program)

    expect(result.status).toBe("succeeded")
    const step2 = result.steps.find((s) => s.id === "step2")
    expect(step2?.status).toBe("skipped")
  })
})
