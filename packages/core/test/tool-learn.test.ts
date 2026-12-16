import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AbsolutePath } from "@opencode/core/schema"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Form } from "@opencode/core/form"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { LearnTool } from "@opencode/core/tool/plugin/learn"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "./lib/tool"

const it = testEffect(Layer.empty)
const sessionID = Session.ID.make("ses_learn_tool_test")

const learnToolNode = makeLocationNode({
  name: "test/learn-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(LearnTool.Plugin)),
  deps: [Tool.node, FSUtil.node, Form.node, Global.node, Location.node, InstructionDiscovery.node, Permission.node],
})

function makeLayer(
  tmp: string,
  ask: (input: Form.CreateInput) => Effect.Effect<Form.TerminalState>,
  permission = permissionLayer({ assert: () => Effect.void }),
) {
  const project = path.join(tmp, "project")
  const config = path.join(tmp, "config")
  const home = path.join(tmp, "home")
  const global = Global.Service.of({
    ...Global.make(),
    config,
    home,
    data: path.join(home, "data"),
    state: path.join(home, "state"),
    cache: path.join(home, "cache"),
    tmp: path.join(home, "tmp"),
    bin: path.join(home, "bin"),
    log: path.join(home, "log"),
    repos: path.join(home, "repos"),
  })
  const directory = AbsolutePath.make(project)
  const form = Layer.mock(Form.Service, { ask })
  return {
    project,
    config,
    layer: AppNodeBuilder.build(
      LayerNode.group([
        Tool.node,
        Bus.node,
        FSUtil.node,
        Form.node,
        Global.node,
        Location.node,
        Permission.node,
        InstructionDiscovery.node,
        learnToolNode,
      ]),
      [
        ...toolNodeReplacements(permission),
        Form.node.replace(form),
        Global.node.replace(Layer.succeed(Global.Service, global)),
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(location({ directory }, { projectDirectory: directory })),
          ),
        ),
      ],
    ),
  }
}

const callLearn = (registry: Tool.Interface, input: Record<string, unknown>, id = "call-learn") =>
  executeTool(registry, {
    sessionID,
    ...toolIdentity,
    call: { type: "tool-call", id, name: "learn", input },
  })

describe("LearnTool", () => {
  it.live("rejects invalid proposals before showing a preview form", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          let captured: Form.CreateInput | undefined
          const { layer } = makeLayer(
            tmp.path,
            (input) =>
              Effect.sync(() => {
                captured = input
                return { status: "cancelled" }
              }),
          )
          yield* Effect.gen(function* () {
            yield* registerToolPlugin(LearnTool.Plugin)
            const registry = yield* Tool.Service
            expect(yield* callLearn(registry, { kind: "rule" })).toMatchObject({
              status: "error",
              error: { message: 'kind="rule" requires text (or content)' },
            })
            expect(yield* callLearn(registry, { kind: "rule", text: "   " })).toMatchObject({
              status: "error",
              error: { message: "Invalid rule: Memory entry is empty" },
            })
            expect(
              yield* callLearn(registry, { kind: "rule", text: "x".repeat(1025) }),
            ).toMatchObject({
              status: "error",
              error: { message: "Invalid rule: Memory entry is 1025 bytes; the limit is 1024 bytes" },
            })
            expect(yield* callLearn(registry, { kind: "skill", name: "only-name" })).toMatchObject({
              status: "error",
              error: { message: 'kind="skill" requires name, description, and content' },
            })
            expect(
              yield* callLearn(registry, {
                kind: "skill",
                name: "Bad Name",
                description: "x",
                content: "body",
              }),
            ).toMatchObject({
              status: "error",
              error: {
                message:
                  "Invalid skill: Skill name must be kebab-case (a-z, 0-9, single hyphens) and at most 64 characters",
              },
            })
            expect(captured).toBeUndefined()
          }).pipe(Effect.provide(layer))
        }),
      ),
    ),
  )

  it.live("previews, edits, validates, deduplicates, and writes project and user rules", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const forms: Form.CreateInput[] = []
          let answer: Form.Answer = { action: "save", content: "  Keep   tests fast  " }
          const assertions: Permission.AssertInput[] = []
          const permission = permissionLayer({
            assert: (input) =>
              Effect.sync(() => {
                assertions.push(input)
              }).pipe(Effect.asVoid),
          })
          const { layer, project, config } = makeLayer(
            tmp.path,
            (input) =>
              Effect.sync(() => {
                forms.push(input)
                return { status: "answered" as const, answer }
              }),
            permission,
          )
          const memoryFile = path.join(project, ".opencode", "memory", "MEMORY.md")
          const userMemoryFile = path.join(config, "memory", "MEMORY.md")
          yield* Effect.gen(function* () {
            yield* registerToolPlugin(LearnTool.Plugin)
            const registry = yield* Tool.Service

            expect(yield* callLearn(registry, { kind: "rule", text: "Original rule" })).toMatchObject({
              status: "completed",
              output: {
                kind: "rule",
                scope: "project",
                path: memoryFile,
                status: "saved",
              },
            })
            expect(forms[0]).toMatchObject({
              title: "Learn project rule",
              metadata: {
                kind: "learn",
                target: "rule",
                scope: "project",
                path: memoryFile,
              },
            })
            expect(forms[0]?.fields).toMatchObject([
              {
                key: "action",
                default: "save",
                options: [
                  { value: "save", label: "Save" },
                  { value: "cancel", label: "Cancel" },
                ],
              },
              { key: "content", default: "Original rule" },
            ])
            expect(yield* Effect.promise(() => fs.readFile(memoryFile, "utf8"))).toBe(
              "# Memory\n\n- Keep tests fast\n",
            )
            expect(assertions[0]).toMatchObject({ action: "edit", resources: [memoryFile] })

            answer = { action: "save", content: "Keep tests fast" }
            expect(yield* callLearn(registry, { kind: "rule", text: "Keep tests fast" })).toMatchObject({
              status: "completed",
              output: { status: "deduplicated", path: memoryFile },
            })
            expect(yield* Effect.promise(() => fs.readFile(memoryFile, "utf8"))).toBe(
              "# Memory\n\n- Keep tests fast\n",
            )

            answer = { action: "save", content: "Shareable preference" }
            expect(yield* callLearn(registry, { kind: "rule", scope: "user", text: "Old" })).toMatchObject({
              status: "completed",
              output: { scope: "user", status: "saved", path: userMemoryFile },
            })
            expect(yield* Effect.promise(() => fs.readFile(userMemoryFile, "utf8"))).toBe(
              "# Memory\n\n- Shareable preference\n",
            )

            answer = { action: "save", content: "   " }
            expect(yield* callLearn(registry, { kind: "rule", text: "Anything" })).toMatchObject({
              status: "error",
              error: { message: "Invalid rule: Memory entry is empty" },
            })
            expect(yield* Effect.promise(() => fs.readFile(memoryFile, "utf8"))).toBe(
              "# Memory\n\n- Keep tests fast\n",
            )

            answer = { action: "cancel" }
            expect(yield* callLearn(registry, { kind: "rule", text: "Cancelled rule" })).toMatchObject({
              status: "error",
              error: { message: "Learning cancelled by the user" },
            })
            expect(yield* Effect.promise(() => fs.readFile(memoryFile, "utf8"))).toBe(
              "# Memory\n\n- Keep tests fast\n",
            )
          }).pipe(Effect.provide(layer))
        }),
      ),
    ),
  )

  it.live("previews and writes an edited reusable skill, then reports unchanged on repeat", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const forms: Form.CreateInput[] = []
          let answer: Form.Answer = {
            action: "save",
            name: "fix-flaky-tests",
            description: "Fix flaky tests",
            content: "1. Reproduce\n2. Fix the race\n3. Re-run",
          }
          const { layer, project } = makeLayer(tmp.path, (input) =>
            Effect.sync(() => {
              forms.push(input)
              return { status: "answered" as const, answer }
            }),
          )
          const skillFile = path.join(project, ".opencode", "skills", "fix-flaky-tests", "SKILL.md")
          yield* Effect.gen(function* () {
            yield* registerToolPlugin(LearnTool.Plugin)
            const registry = yield* Tool.Service

            expect(
              yield* callLearn(registry, {
                kind: "skill",
                name: "draft-name",
                description: "Draft description",
                content: "Draft body",
              }),
            ).toMatchObject({
              status: "completed",
              output: { kind: "skill", scope: "project", path: skillFile, status: "saved" },
            })
            expect(forms[0]?.fields).toMatchObject([
              { key: "action", default: "save" },
              { key: "name", default: "draft-name" },
              { key: "description", default: "Draft description" },
              { key: "content", default: "Draft body" },
            ])
            const written = yield* Effect.promise(() => fs.readFile(skillFile, "utf8"))
            expect(written).toContain('name: "fix-flaky-tests"')
            expect(written).toContain('description: "Fix flaky tests"')
            expect(written).toContain("2. Fix the race")

            answer = {
              action: "save",
              name: "fix-flaky-tests",
              description: "Fix flaky tests",
              content: "1. Reproduce\n2. Fix the race\n3. Re-run",
            }
            expect(
              yield* callLearn(registry, {
                kind: "skill",
                name: "fix-flaky-tests",
                description: "Fix flaky tests",
                content: "1. Reproduce\n2. Fix the race\n3. Re-run",
              }),
            ).toMatchObject({
              status: "completed",
              output: { status: "unchanged", path: skillFile },
            })

            answer = {
              action: "save",
              name: "Bad Name",
              description: "Bad",
              content: "Body",
            }
            expect(
              yield* callLearn(registry, {
                kind: "skill",
                name: "fix-flaky-tests",
                description: "Fix flaky tests",
                content: "Body",
              }),
            ).toMatchObject({
              status: "error",
              error: {
                message:
                  "Invalid skill: Skill name must be kebab-case (a-z, 0-9, single hyphens) and at most 64 characters",
              },
            })
          }).pipe(Effect.provide(layer))
        }),
      ),
    ),
  )

  it.live("does not write when edit permission is denied", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          let requests = 0
          const denied = permissionLayer({
            assert: (input) =>
              Effect.fail(
                new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                }),
              ),
          })
          const { layer, project } = makeLayer(
            tmp.path,
            () =>
              Effect.sync(() => {
                requests++
                return { status: "answered" as const, answer: { action: "save", content: "Blocked rule" } }
              }),
            denied,
          )
          const memoryFile = path.join(project, ".opencode", "memory", "MEMORY.md")
          yield* Effect.gen(function* () {
            yield* registerToolPlugin(LearnTool.Plugin)
            const registry = yield* Tool.Service
            expect(yield* callLearn(registry, { kind: "rule", text: "Blocked rule" })).toMatchObject({
              status: "error",
              error: { type: "permission.rejected", message: "Permission denied: edit" },
            })
            expect(requests).toBe(1)
            expect(
              yield* Effect.promise(() =>
                fs
                  .readFile(memoryFile, "utf8")
                  .then(() => true)
                  .catch(() => false),
              ),
            ).toBe(false)
          }).pipe(Effect.provide(layer))
        }),
      ),
    ),
  )
})
