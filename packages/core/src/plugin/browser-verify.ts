export * as BrowserVerifyPlugin from "./browser-verify.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionIdleBackground } from "@opencode/plugin/effect/session"
import { BrowserVerification } from "@opencode/schema/browser-verification"
import { Session } from "@opencode/schema/session"
import { isRecord } from "@opencode/util/record"
import { Cause, Clock, Effect, Option, Schema, Semaphore, Stream } from "effect"
import { Config } from "../config.js"

export const MAX_VERIFICATION_ATTEMPTS = 3
export const CONTROL_TOOL = "browser_verification"
const PREFIX = "session:"
const MAX_TRACKED_FILES = 200

type State = BrowserVerification.State

const decodeState = Schema.decodeUnknownOption(BrowserVerification.State)

const UI_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".styl",
  ".stylus",
  ".pcss",
  ".jsx",
  ".tsx",
  ".vue",
  ".svelte",
  ".astro",
  ".mdx",
  ".hbs",
  ".ejs",
  ".pug",
  ".twig",
  ".liquid",
])
const UI_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"])
const UI_SEGMENTS = new Set([
  "ui",
  "web",
  "webapp",
  "frontend",
  "front-end",
  "client",
  "browser",
  "components",
  "component",
  "pages",
  "page",
  "views",
  "view",
  "routes",
  "styles",
  "style",
  "templates",
  "template",
  "public",
  "static",
  "www",
  "app",
  "apps",
  "screens",
  "screen",
  "layouts",
  "layout",
  "widgets",
  "widget",
  "sidebar",
  "modals",
  "modal",
  "desktop",
  "electron",
  "site",
  "website",
  "marketing",
  "landing",
])
const NON_UI_PATH = /(^|\/)(__tests__|__mocks__|tests?|specs?)(\/|$)|\.(test|spec)\.[^/]+$/i

const EDIT_TOOL_NAMES = new Set(["edit", "write", "patch", "multi_edit", "apply_patch", "create_file"])
const BROWSER_NON_VERIFYING = new Set([
  "browser_tabs_list",
  "browser_tabs_focus",
  "browser_tabs_close",
  "browser_stop",
])

const canonicalToolName = (name: string) => name.trim().toLowerCase().replaceAll(".", "_")

export function isEditTool(name: string) {
  const tool = canonicalToolName(name)
  return EDIT_TOOL_NAMES.has(tool) || /(?:^|_)(?:edit|write|patch)$/.test(tool)
}

export function isUIFile(input: string) {
  const normalized = input.trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase()
  if (!normalized || NON_UI_PATH.test(normalized)) return false
  const segments = normalized.split("/")
  const base = segments.at(-1) ?? normalized
  const dot = base.lastIndexOf(".")
  const extension = dot >= 0 ? base.slice(dot) : ""
  if (UI_EXTENSIONS.has(extension)) return true
  if (!UI_SCRIPT_EXTENSIONS.has(extension)) return false
  return segments.some((segment) => UI_SEGMENTS.has(segment))
}

export function isVerifyingBrowserTool(name: string) {
  const tool = canonicalToolName(name)
  if (tool === CONTROL_TOOL) return false
  if (!tool.startsWith("browser_")) return false
  return !BROWSER_NON_VERIFYING.has(tool)
}

/** Workspace paths a successful edit tool call changed, including patch headers. */
export function editedPaths(tool: string, input: unknown): string[] {
  if (!isEditTool(tool) || !isRecord(input)) return []
  const paths: string[] = []
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) paths.push(value.trim().replaceAll("\\", "/").replace(/^\.\//, ""))
  }
  add(input.path)
  add(input.filePath)
  add(input.file_path)
  if (typeof input.patchText === "string") {
    for (const match of input.patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/gm)) add(match[1])
    for (const match of input.patchText.matchAll(/^\*\*\* Move to:\s*(.+?)\s*$/gm)) add(match[1])
  }
  if (Array.isArray(input.files)) {
    for (const file of input.files) {
      if (typeof file === "string") add(file)
      else if (isRecord(file)) {
        add(file.path)
        add(file.filePath)
        add(file.file_path)
      }
    }
  }
  return Array.from(new Set(paths))
}

export function browserAvailable(session: Pick<Session.Info, "permissions">) {
  return (
    session.permissions?.some(
      (rule) => rule.effect === "allow" && rule.action === "browser" && rule.resource === "*",
    ) ?? false
  )
}

function summarizeFiles(files: readonly string[]) {
  const shown = files.slice(0, 10)
  const hidden = files.length - shown.length
  return shown.join(", ") + (hidden > 0 ? `, and ${hidden} more` : "")
}

function continuation(state: State) {
  const files = state.files.length
    ? state.files.map((file) => `- ${file}`).join("\n")
    : "- (UI files changed)"
  return `Browser verification required (attempt ${state.attempts}/${MAX_VERIFICATION_ATTEMPTS}).

UI-affecting files changed since the last successful browser verification:
${files}

Verify the affected UI in the browser before finishing. Use browser.tabs.open or browser.navigate to load the page, then inspect it with browser.snapshot, browser.evaluate, browser.console, or browser.screenshot. A successful browser check after the last UI edit clears this requirement; if no browser is attached, browser tools will report that.`
}

function failureDiagnostic(files: readonly string[], available: boolean) {
  return `Browser verification failed after ${MAX_VERIFICATION_ATTEMPTS} attempts: UI changes to ${summarizeFiles(files)} were not verified with the browser.${available ? "" : " No browser is attached to this session."}`
}

export const Plugin = define({
  id: "opencode.browser.verification",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const lock = Semaphore.makeUnsafe(1)

    const mode = Effect.fn("BrowserVerifyPlugin.mode")(function* () {
      const configured = Config.latest(yield* config.entries(), "browser")
      return configured?.verification ?? "auto"
    })

    const read = Effect.fn("BrowserVerifyPlugin.read")(function* (sessionID: Session.ID) {
      const value = yield* ctx.storage.get(PREFIX + sessionID)
      return value === undefined ? undefined : Option.getOrUndefined(decodeState(value))
    })

    const write = Effect.fn("BrowserVerifyPlugin.write")(function* (sessionID: Session.ID, state: State | undefined) {
      if (state === undefined) return yield* ctx.storage.remove(PREFIX + sessionID)
      yield* ctx.storage.set(PREFIX + sessionID, state)
    })

    const mergeFiles = (existing: readonly string[], added: readonly string[]) =>
      Array.from(new Set([...existing, ...added])).slice(-MAX_TRACKED_FILES)

    const guard = <A, E>(label: string, effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(label, { cause }),
        ),
        Effect.asVoid,
      )

    yield* ctx.tool.hook("execute.after", (event) => {
      if (event.status !== "completed") return Effect.void
      if (canonicalToolName(event.tool) === CONTROL_TOOL) return Effect.void
      const name = event.tool
      if (isVerifyingBrowserTool(name)) {
        const output = event.result.output
        if (isRecord(output) && output.met === false) return Effect.void
        return guard(
          "browser verification update failed",
          lock.withPermit(
            Effect.gen(function* () {
              const current = yield* read(event.sessionID)
              if (current?.status !== "pending" && current?.status !== "failed") return
              yield* write(event.sessionID, {
                status: "satisfied",
                files: [],
                attempts: 0,
                updatedAt: yield* Clock.currentTimeMillis,
              })
            }),
          ),
        )
      }
      if (!isEditTool(name)) return Effect.void
      const paths = editedPaths(name, event.input).filter(isUIFile)
      if (paths.length === 0) return Effect.void
      return guard(
        "browser verification edit tracking failed",
        lock.withPermit(
          Effect.gen(function* () {
            if ((yield* mode()) === "off") return
            const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
            if (Option.isNone(session)) return
            if (session.value.parentID !== undefined && !browserAvailable(session.value)) return
            const current = yield* read(event.sessionID)
            const updatedAt = yield* Clock.currentTimeMillis
            if (current?.status === "pending") {
              yield* write(event.sessionID, {
                ...current,
                files: mergeFiles(current.files, paths),
                updatedAt,
              })
              return
            }
            // A new edit after a previous pass or failure starts a fresh verification cycle.
            yield* write(event.sessionID, {
              status: "pending",
              files: mergeFiles(current?.files ?? [], paths),
              attempts: 0,
              updatedAt,
            })
          }),
        ),
      )
    })

    const idle = Effect.fn("BrowserVerifyPlugin.idle")(function* (
      sessionID: Session.ID,
      background: ReadonlyArray<SessionIdleBackground>,
    ) {
      const currentMode = yield* mode()
      if (currentMode === "off") return
      const session = yield* ctx.session.get({ sessionID }).pipe(Effect.option)
      if (Option.isNone(session)) return
      const available = browserAvailable(session.value)
      if (session.value.parentID !== undefined && !available) return
      if (currentMode === "auto" && !available) return
      if (
        background.some(
          (work) =>
            (work.kind === "subagent" || work.kind === "image" || work.kind === "video" || work.kind === "codemode") &&
            work.sessionID === sessionID,
        )
      )
        return

      const outcome = yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* read(sessionID)
          if (state?.status !== "pending") return undefined
          if (state.attempts >= MAX_VERIFICATION_ATTEMPTS) {
            const failed: State = {
              ...state,
              status: "failed",
              diagnostic: failureDiagnostic(state.files, available),
              updatedAt: yield* Clock.currentTimeMillis,
            }
            yield* write(sessionID, failed)
            return { kind: "failed" as const, state: failed }
          }
          const next: State = {
            ...state,
            attempts: state.attempts + 1,
            updatedAt: yield* Clock.currentTimeMillis,
          }
          yield* write(sessionID, next)
          return { kind: "continue" as const, state: next }
        }),
      )
      if (!outcome) return
      if (outcome.kind === "failed") {
        yield* Effect.logWarning(outcome.state.diagnostic ?? "browser verification failed", {
          sessionID,
          files: outcome.state.files,
          attempts: outcome.state.attempts,
        })
        return
      }
      yield* ctx.session.synthetic({
        sessionID,
        text: continuation(outcome.state),
        metadata: {
          source: "browser.verification",
          attempt: outcome.state.attempts,
          files: outcome.state.files,
        },
      })
    })

    yield* ctx.session.hook("experimental.idle", (event) =>
      guard(
        "browser verification idle check failed",
        idle(event.sessionID, event.background).pipe(Effect.asVoid),
      ),
    )

    yield* ctx.event
      .subscribe({ types: ["session.deleted"] })
      .pipe(
        Stream.runForEach((event) =>
          ctx.storage
            .remove(PREFIX + event.data.sessionID)
            .pipe(Effect.catchCause((cause) => Effect.logWarning("failed to clear browser verification state", { cause }))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    const ControlInput = Schema.Struct({})
    const ControlOutput = Schema.NullOr(BrowserVerification.State)

    const control = Effect.fn("BrowserVerifyPlugin.control")(function* (sessionID: Session.ID, action: string) {
      if (action === "reset") {
        yield* lock.withPermit(write(sessionID, undefined))
        return { state: undefined, message: "Browser verification state reset." }
      }
      if (action === "satisfy") {
        const state: State = {
          status: "satisfied",
          files: [],
          attempts: 0,
          updatedAt: yield* Clock.currentTimeMillis,
        }
        yield* lock.withPermit(write(sessionID, state))
        return { state, message: `Browser verification marked satisfied for ${sessionID}.` }
      }
      const state = yield* lock.withPermit(read(sessionID))
      return {
        state,
        message: state
          ? `Browser verification: ${state.status}; files: ${state.files.join(", ") || "none"}; attempts: ${state.attempts};${state.diagnostic ? ` diagnostic: ${state.diagnostic}` : ""}`
          : `No browser verification state for ${sessionID}.`,
      }
    })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: CONTROL_TOOL,
          description:
            "Inspect the browser verification requirement for the current session after UI-affecting edits.",
          input: ControlInput,
          output: ControlOutput,
          options: { codemode: true },
          execute: (_input, context) =>
            control(context.sessionID, "inspect").pipe(
              Effect.map((result) => ({
                output: result.state ?? null,
                content: [{ type: "text" as const, text: result.message }],
              })),
            ),
        })
      })
      .pipe(Effect.orDie)

    yield* ctx.command
      .transform((editor) => {
        editor.add({
          name: "browser-verification",
          description: "inspect, satisfy or reset browser verification [inspect|satisfy|reset]",
          execute: (input) =>
            Effect.gen(function* () {
              const raw = input.prompt.text.trim().toLowerCase()
              const action = raw === "" ? "inspect" : raw
              if (action !== "inspect" && action !== "satisfy" && action !== "reset")
                return yield* Effect.fail(new Error("Usage: /browser-verification [inspect|satisfy|reset]"))
              const result = yield* control(input.sessionID, action)
              if (action === "inspect") return yield* Effect.fail(new Error(result.message))
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
})
