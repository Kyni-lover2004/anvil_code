import { describe, expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionEvent } from "@opencode/core/session/event"
import { Config } from "@opencode/core/config"
import {
  BrowserVerifyPlugin,
  browserAvailable,
  editedPaths,
  isEditTool,
  isUIFile,
  isVerifyingBrowserTool,
} from "@opencode/core/plugin/browser-verify"
import type { CommandDefinition, CommandEditor } from "@opencode/plugin/effect/command"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import type { Context } from "@opencode/plugin/effect/plugin"
import { BrowserVerification } from "@opencode/schema/browser-verification"
import { Document, Info } from "@opencode/schema/config"
import { Event } from "@opencode/schema/event"
import { Money } from "@opencode/schema/money"
import { Permission } from "@opencode/schema/permission"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { Tool } from "@opencode/schema/tool"
import { DateTime, Effect, Option, Queue, Schema, Stream } from "effect"
import { it } from "../lib/effect"
import { host } from "./host"

const BROWSER_GRANT: Permission.Ruleset = [{ action: "browser", resource: "*", effect: "allow" }]
const directory = AbsolutePath.make("/workspace")
const location = Location.Ref.make({ directory })

const sessionInfo = (
  id: string,
  options: { readonly parentID?: string; readonly browser?: boolean; readonly permissions?: Permission.Ruleset } = {},
) =>
  Session.Info.make({
    id: Session.ID.make(id),
    ...(options.parentID === undefined ? {} : { parentID: Session.ID.make(options.parentID) }),
    projectID: Project.ID.global,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location,
    permissions: options.permissions ?? (options.browser ? BROWSER_GRANT : undefined),
  })

type Mode = "off" | "auto" | "required"
type SyntheticCall = Parameters<Context["session"]["synthetic"]>[0]
type State = BrowserVerification.State

const decodeState = Schema.decodeUnknownOption(BrowserVerification.State)

const configDocument = (mode?: Mode) =>
  mode === undefined
    ? []
    : [
        new Document({
          type: "document",
          info: Schema.decodeUnknownSync(Info)({ browser: { verification: mode } }),
        }),
      ]

const run = Effect.fnUntraced(function* (options: { readonly mode?: Mode; readonly sessions?: ReadonlyArray<Session.Info> } = {}) {
  const stored = new Map<string, Schema.Json>()
  const sessions = new Map<Session.ID, Session.Info>()
  for (const session of options.sessions ?? []) sessions.set(session.id, session)
  const synthetic: SyntheticCall[] = []
  const commands = new Map<string, CommandDefinition>()
  const tools = new Map<string, Tool.Info>()
  const deleted = yield* Queue.unbounded<SessionEvent.Deleted>()
  let toolHook: ((event: ToolHooks["execute.after"]) => Effect.Effect<void>) | undefined
  let idleHook: ((event: SessionHooks["experimental.idle"]) => Effect.Effect<void>) | undefined

  const toolEditor: ToolEditor = {
    list: () => [],
    get: () => undefined,
    namespace: () => {},
    add: (tool) => {
      tools.set(tool.name, tool as Tool.Info)
    },
    update: () => {},
    remove: () => {},
  }
  const commandEditor: CommandEditor = {
    add: (definition) => {
      commands.set(definition.name, definition)
    },
  }

  yield* BrowserVerifyPlugin.Plugin.effect(
    host({
      storage: {
        get: (key) => Effect.sync(() => stored.get(key)),
        set: (key, value) =>
          Effect.sync(() => {
            stored.set(key, value)
          }),
        remove: (key) =>
          Effect.sync(() => {
            stored.delete(key)
          }),
        scan: () => Effect.die("unused storage.scan"),
      },
      event: {
        subscribe: () => Stream.fromQueue(deleted),
      },
      session: {
        get: ({ sessionID }) => {
          const session = sessions.get(sessionID)
          return session ? Effect.succeed(session) : Effect.die(new Error(`unknown session ${sessionID}`))
        },
        hook: (name, callback) => {
          if (name === "experimental.idle") {
            // Hook names and callbacks are correlated, but TypeScript does not narrow this generic registration API.
            // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
            idleHook = callback as unknown as (event: SessionHooks["experimental.idle"]) => Effect.Effect<void>
          }
          return Effect.succeed({ dispose: Effect.void })
        },
        synthetic: (input) => {
          synthetic.push(input)
          return Effect.succeed(
            SessionInbox.Synthetic.make({
              id: SessionMessage.ID.make(`msg_synthetic_${synthetic.length}`),
              sessionID: input.sessionID,
              time: { created: DateTime.makeUnsafe(synthetic.length) },
              type: "synthetic",
              payload: {
                text: input.text,
                ...(input.description === undefined ? {} : { description: input.description }),
                ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
              },
              delivery: input.delivery ?? "steer",
            }),
          )
        },
      },
      tool: {
        transform: (callback) => {
          callback(toolEditor)
          return Effect.succeed({ dispose: Effect.void })
        },
        reload: () => Effect.die("unused tool.reload"),
        list: () => Effect.die("unused tool.list"),
        hook: (name, callback) => {
          if (name === "execute.after") {
            // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
            toolHook = callback as unknown as (event: ToolHooks["execute.after"]) => Effect.Effect<void>
          }
          return Effect.succeed({ dispose: Effect.void })
        },
      },
      command: {
        transform: (callback) => {
          callback(commandEditor)
          return Effect.succeed({ dispose: Effect.void })
        },
        list: () => Effect.die("unused command.list"),
        reload: () => Effect.die("unused command.reload"),
      },
    }),
  ).pipe(Effect.provide(Config.testLayer(configDocument(options.mode))))

  if (!toolHook) return yield* Effect.die("browser verification plugin did not register its tool hook")
  if (!idleHook) return yield* Effect.die("browser verification plugin did not register its idle hook")
  const activeToolHook = toolHook
  const activeIdleHook = idleHook

  const eventBase = (sessionID: string, tool: string, input: unknown) => ({
    tool,
    codemode: false,
    sessionID: Session.ID.make(sessionID),
    agent: Agent.ID.make("build"),
    messageID: SessionMessage.ID.make("msg_browser_verify"),
    id: Tool.CallID.make("call_browser_verify"),
    input,
  })

  return {
    stored,
    sessions,
    synthetic,
    commands,
    tools,
    state(sessionID: string): State | undefined {
      const value = stored.get(`session:${sessionID}`)
      return value === undefined ? undefined : Option.getOrUndefined(decodeState(value))
    },
    edit(sessionID: string, tool: string, input: unknown) {
      return activeToolHook({ ...eventBase(sessionID, tool, input), status: "completed", result: {} })
    },
    browser(sessionID: string, tool: string, output?: unknown) {
      return activeToolHook({
        ...eventBase(sessionID, tool, {}),
        status: "completed",
        result: output === undefined ? {} : { output },
      })
    },
    failedEdit(sessionID: string, tool: string, input: unknown) {
      return activeToolHook({
        ...eventBase(sessionID, tool, input),
        status: "error",
        error: new Tool.Error({ message: "edit failed" }),
      })
    },
    idle(sessionID: string, background: SessionHooks["experimental.idle"]["background"] = []) {
      return activeIdleHook({ sessionID: Session.ID.make(sessionID), background })
    },
    deleteSession: (sessionID: string) =>
      Effect.gen(function* () {
        const id = Session.ID.make(sessionID)
        const durable = { aggregateID: id, seq: Event.Seq.make(0), version: Event.Version.make(1) }
        yield* Queue.offer(deleted, {
          id: Event.ID.create(),
          created: 0,
          durable,
          type: "session.deleted",
          data: { sessionID: id },
        })
        for (let index = 0; index < 5; index++) yield* Effect.yieldNow
      }),
  }
})

const idleBackgroundOf = (sessionID: string, kind: "shell" | "subagent") =>
  kind === "shell"
    ? ([{ kind: "shell", sessionID: Session.ID.make(sessionID), shellID: "sh_1", command: "sleep 1" }] as const)
    : ([
        {
          kind: "subagent",
          sessionID: Session.ID.make(sessionID),
          childSessionID: Session.ID.make("ses_child"),
          agent: "general",
          description: "child",
        },
      ] as const)

describe("browser verification classification", () => {
  it.effect("recognizes UI files, non-UI files, edit tools and browser verification tools", () =>
    Effect.sync(() => {
      expect(isUIFile("src/components/Button.tsx")).toBe(true)
      expect(isUIFile("web/styles/site.css")).toBe(true)
      expect(isUIFile("packages/app/index.html")).toBe(true)
      expect(isUIFile("packages/core/src/foo.ts")).toBe(false)
      expect(isUIFile("README.md")).toBe(false)
      expect(isUIFile("src/components/Button.test.tsx")).toBe(false)
      expect(isUIFile("src/__tests__/Page.tsx")).toBe(false)
      expect(isEditTool("edit")).toBe(true)
      expect(isEditTool("write")).toBe(true)
      expect(isEditTool("patch")).toBe(true)
      expect(isEditTool("multi_edit")).toBe(true)
      expect(isEditTool("read")).toBe(false)
      expect(isVerifyingBrowserTool("browser_tabs_open")).toBe(true)
      expect(isVerifyingBrowserTool("browser_snapshot")).toBe(true)
      expect(isVerifyingBrowserTool("browser_tabs_list")).toBe(false)
      expect(isVerifyingBrowserTool("browser_stop")).toBe(false)
      expect(isVerifyingBrowserTool(BrowserVerifyPlugin.CONTROL_TOOL)).toBe(false)
      expect(isVerifyingBrowserTool("edit")).toBe(false)
    }),
  )

  it.effect("extracts paths from edit, write and patch inputs", () =>
    Effect.sync(() => {
      expect(editedPaths("edit", { path: "src/App.tsx" })).toEqual(["src/App.tsx"])
      expect(editedPaths("write", { filePath: "web/index.html" })).toEqual(["web/index.html"])
      expect(
        editedPaths("patch", {
          patchText: [
            "*** Begin Patch",
            "*** Add File: src/pages/New.tsx",
            "*** Update File: src/App.tsx",
            "*** Move to: src/Routes.tsx",
            "*** End Patch",
          ].join("\n"),
        }),
      ).toEqual(["src/pages/New.tsx", "src/App.tsx", "src/Routes.tsx"])
      expect(editedPaths("read", { path: "src/App.tsx" })).toEqual([])
    }),
  )

  it.effect("treats only a session browser grant as browser availability", () =>
    Effect.sync(() => {
      expect(browserAvailable(sessionInfo("ses_granted", { browser: true }))).toBe(true)
      expect(browserAvailable(sessionInfo("ses_plain"))).toBe(false)
      expect(
        browserAvailable(
          sessionInfo("ses_other_allow", {
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          }),
        ),
      ).toBe(false)
    }),
  )
})

describe("browser verification plugin", () => {
  it.effect("does not track edits or continue sessions when disabled", () =>
    Effect.gen(function* () {
      const plugin = yield* run({ mode: "off", sessions: [sessionInfo("ses_off", { browser: true })] })
      yield* plugin.edit("ses_off", "edit", { path: "src/App.tsx" })
      expect(plugin.state("ses_off")).toBeUndefined()
      yield* plugin.idle("ses_off")
      expect(plugin.synthetic).toHaveLength(0)
      expect(plugin.state("ses_off")).toBeUndefined()
    }),
  )

  it.effect("ignores non-UI edits, failed edits and non-edit tools", () =>
    Effect.gen(function* () {
      const plugin = yield* run({
        mode: "required",
        sessions: [sessionInfo("ses_non_ui", { browser: true })],
      })
      yield* plugin.edit("ses_non_ui", "edit", { path: "packages/core/src/index.ts" })
      yield* plugin.edit("ses_non_ui", "read", { path: "src/components/Button.tsx" })
      yield* plugin.failedEdit("ses_non_ui", "edit", { path: "src/components/Button.tsx" })
      yield* plugin.edit("ses_non_ui", "edit", { path: "src/components/Button.test.tsx" })
      expect(plugin.state("ses_non_ui")).toBeUndefined()
      yield* plugin.idle("ses_non_ui")
      expect(plugin.synthetic).toHaveLength(0)
    }),
  )

  it.effect("tracks UI edits in auto mode and clears the requirement after a successful browser call", () =>
    Effect.gen(function* () {
      const plugin = yield* run({ sessions: [sessionInfo("ses_auto", { browser: true })] })
      yield* plugin.edit("ses_auto", "edit", { path: "src/App.tsx" })
      yield* plugin.edit("ses_auto", "write", { path: "src/components/Button.tsx" })
      expect(plugin.state("ses_auto")).toMatchObject({
        status: "pending",
        files: ["src/App.tsx", "src/components/Button.tsx"],
        attempts: 0,
      })

      yield* plugin.idle("ses_auto")
      expect(plugin.synthetic).toHaveLength(1)
      expect(plugin.synthetic[0]?.text).toContain("src/App.tsx")
      expect(plugin.synthetic[0]?.text).toContain("attempt 1/3")
      expect(plugin.synthetic[0]?.metadata).toMatchObject({
        source: "browser.verification",
        attempt: 1,
        files: ["src/App.tsx", "src/components/Button.tsx"],
      })
      expect(plugin.state("ses_auto")).toMatchObject({ status: "pending", attempts: 1 })

      // A wait that did not meet its condition is not a successful verification.
      yield* plugin.browser("ses_auto", "browser_wait", { met: false, waited: "selector" })
      expect(plugin.state("ses_auto")?.status).toBe("pending")

      yield* plugin.browser("ses_auto", "browser_snapshot", { text: "main" })
      expect(plugin.state("ses_auto")).toMatchObject({ status: "satisfied", files: [], attempts: 0 })

      yield* plugin.idle("ses_auto")
      expect(plugin.synthetic).toHaveLength(1)
    }),
  )

  it.effect("skips auto verification when no browser is attached", () =>
    Effect.gen(function* () {
      const plugin = yield* run({ sessions: [sessionInfo("ses_no_browser")] })
      yield* plugin.edit("ses_no_browser", "edit", { path: "src/App.tsx" })
      expect(plugin.state("ses_no_browser")).toMatchObject({ status: "pending", attempts: 0 })
      yield* plugin.idle("ses_no_browser")
      expect(plugin.synthetic).toHaveLength(0)
      expect(plugin.state("ses_no_browser")).toMatchObject({ status: "pending", attempts: 0 })
    }),
  )

  it.effect("waits while the session's own subagent is running", () =>
    Effect.gen(function* () {
      const plugin = yield* run({ sessions: [sessionInfo("ses_busy", { browser: true })] })
      yield* plugin.edit("ses_busy", "edit", { path: "src/App.tsx" })
      yield* plugin.idle("ses_busy", idleBackgroundOf("ses_busy", "subagent"))
      expect(plugin.synthetic).toHaveLength(0)
      expect(plugin.state("ses_busy")?.attempts).toBe(0)

      yield* plugin.idle("ses_busy", idleBackgroundOf("ses_busy", "shell"))
      expect(plugin.synthetic).toHaveLength(1)
    }),
  )

  it.effect("caps continuations in required mode and records a failed diagnostic", () =>
    Effect.gen(function* () {
      const plugin = yield* run({
        mode: "required",
        sessions: [sessionInfo("ses_required", { browser: true })],
      })
      yield* plugin.edit("ses_required", "edit", { path: "src/components/Button.tsx" })
      for (const attempt of [1, 2, 3]) {
        yield* plugin.idle("ses_required")
        expect(plugin.synthetic).toHaveLength(attempt)
        expect(plugin.state("ses_required")).toMatchObject({ status: "pending", attempts: attempt })
      }
      yield* plugin.idle("ses_required")
      expect(plugin.synthetic).toHaveLength(3)
      expect(plugin.state("ses_required")).toMatchObject({
        status: "failed",
        files: ["src/components/Button.tsx"],
        attempts: 3,
      })
      expect(plugin.state("ses_required")?.diagnostic).toContain("src/components/Button.tsx")
      expect(plugin.state("ses_required")?.diagnostic).toContain("Browser verification failed after 3 attempts")

      // A new edit reopens a fresh bounded cycle after failure.
      yield* plugin.edit("ses_required", "edit", { path: "src/components/Footer.tsx" })
      expect(plugin.state("ses_required")).toMatchObject({
        status: "pending",
        files: ["src/components/Button.tsx", "src/components/Footer.tsx"],
        attempts: 0,
      })
    }),
  )

  it.effect("fails clearly in required mode when no browser is attached", () =>
    Effect.gen(function* () {
      const plugin = yield* run({ mode: "required", sessions: [sessionInfo("ses_required_no_browser")] })
      yield* plugin.edit("ses_required_no_browser", "edit", { path: "web/index.html" })
      for (let round = 0; round < 4; round++) yield* plugin.idle("ses_required_no_browser")
      expect(plugin.synthetic).toHaveLength(3)
      expect(plugin.state("ses_required_no_browser")?.status).toBe("failed")
      expect(plugin.state("ses_required_no_browser")?.diagnostic).toContain("No browser is attached to this session.")
    }),
  )

  it.effect("skips subagents that cannot browse but tracks ones with their own browser grant", () =>
    Effect.gen(function* () {
      const plugin = yield* run({
        mode: "required",
        sessions: [
          sessionInfo("ses_child_plain", { parentID: "ses_parent" }),
          sessionInfo("ses_child_browser", { parentID: "ses_parent", browser: true }),
        ],
      })
      yield* plugin.edit("ses_child_plain", "edit", { path: "src/App.tsx" })
      expect(plugin.state("ses_child_plain")).toBeUndefined()
      yield* plugin.idle("ses_child_plain")
      expect(plugin.synthetic).toHaveLength(0)

      yield* plugin.edit("ses_child_browser", "edit", { path: "src/App.tsx" })
      expect(plugin.state("ses_child_browser")?.status).toBe("pending")
      yield* plugin.idle("ses_child_browser")
      expect(plugin.synthetic).toHaveLength(1)
    }),
  )

  it.effect("supports inspect, satisfy and reset through the command and inspect through the tool", () =>
    Effect.gen(function* () {
      const plugin = yield* run({
        mode: "required",
        sessions: [sessionInfo("ses_control", { browser: true })],
      })
      const command = plugin.commands.get("browser-verification")
      const controlTool = plugin.tools.get(BrowserVerifyPlugin.CONTROL_TOOL)
      if (!command) return yield* Effect.die("browser-verification command was not registered")
      if (!controlTool) return yield* Effect.die("browser verification tool was not registered")
      const invocation = (text: string) => ({
        sessionID: Session.ID.make("ses_control"),
        prompt: { text },
        delivery: "steer" as const,
      })
      const toolContext: Tool.Context = {
        sessionID: Session.ID.make("ses_control"),
        agent: Agent.ID.make("build"),
        messageID: SessionMessage.ID.make("msg_browser_verify"),
        id: Tool.CallID.make("call_browser_verify"),
        progress: () => Effect.void,
        tool: { call: () => Effect.die("unused tool.call") },
      }

      yield* plugin.edit("ses_control", "edit", { path: "src/App.tsx" })
      const inspected = yield* controlTool.execute({}, toolContext)
      expect(inspected.output).toMatchObject({ status: "pending", files: ["src/App.tsx"] })

      const inspectedCommand = yield* Effect.exit(command.execute(invocation("inspect")))
      expect(inspectedCommand._tag).toBe("Failure")

      yield* command.execute(invocation("satisfy"))
      expect(plugin.state("ses_control")).toMatchObject({ status: "satisfied", files: [], attempts: 0 })

      yield* plugin.edit("ses_control", "edit", { path: "web/index.html" })
      expect(plugin.state("ses_control")?.status).toBe("pending")
      yield* command.execute(invocation("reset"))
      expect(plugin.state("ses_control")).toBeUndefined()

      const invalid = yield* Effect.exit(command.execute(invocation("bogus")))
      expect(invalid._tag).toBe("Failure")
    }),
  )

  it.effect("removes persisted state when the session is deleted", () =>
    Effect.gen(function* () {
      const plugin = yield* run({ sessions: [sessionInfo("ses_deleted", { browser: true })] })
      yield* plugin.edit("ses_deleted", "edit", { path: "src/App.tsx" })
      expect(plugin.state("ses_deleted")?.status).toBe("pending")
      yield* plugin.deleteSession("ses_deleted")
      expect(plugin.stored.has("session:ses_deleted")).toBe(false)
    }),
  )
})
