export * as ConfigHooksPlugin from "./hooks.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import type { ConfigHook } from "@opencode/schema/config/hooks"
import { Tool } from "@opencode/schema/tool"
import { AppProcess } from "@opencode/util/process"
import { Duration, Effect, Ref, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { Config } from "../../config.js"
import { Location } from "../../location.js"
import { ShellSelect } from "../../shell/select.js"

const DEFAULT_TIMEOUT_MS = 30_000

interface Hook {
  readonly key: string
  readonly info: ConfigHook.Info
  readonly test: (text: string) => boolean
}

const noMatch = () => false

function compileMatcher(pattern: string | undefined): (text: string) => boolean {
  if (pattern === undefined) return () => true
  try {
    const regex = new RegExp(pattern)
    return (text) => regex.test(text)
  } catch {
    return noMatch
  }
}

function loadHooks(entries: ReadonlyArray<Entry>): Hook[] {
  const merged = new Map<string, ConfigHook.Info>()
  for (const entry of entries) {
    if (entry.type !== "document") continue
    for (const [key, hook] of Object.entries(entry.info.hooks ?? {})) {
      merged.set(key, hook)
    }
  }
  const hooks: Hook[] = []
  for (const [key, info] of merged) {
    if (typeof info?.command !== "string" || info.command.length === 0) continue
    hooks.push({ key, info, test: compileMatcher(info.matcher) })
  }
  return hooks
}

function execute(hook: Hook, shell: string, processes: AppProcess.Interface, location: Location.Interface) {
  const timeoutMs = hook.info.timeout ?? DEFAULT_TIMEOUT_MS
  return processes
    .run(
      ChildProcess.make(shell, ShellSelect.args(shell, hook.info.command), {
        cwd: location.directory,
        stdin: "ignore",
        extendEnv: true,
      }),
      { combineOutput: true, timeout: Duration.millis(timeoutMs) },
    )
    .pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.void
          : Effect.fail(
              new AppProcess.AppProcessError({
                command: hook.info.command,
                exitCode: result.exitCode,
                stderr: result.stderr.toString("utf8"),
              }),
            ),
      ),
      Effect.mapError((error) => ({
        message: `Hook ${hook.key} (${hook.info.event}) failed: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      })),
    )
}

export const Plugin = define({
  id: "opencode.config.hooks",
  effect: Effect.fn("ConfigHooksPlugin")(function* (ctx) {
    const config = yield* Config.Service
    const processes = yield* AppProcess.Service
    const shellSelect = yield* ShellSelect.Service
    const location = yield* Location.Service
    const hooksRef = yield* Ref.make<Hook[]>([])

    const reload = Effect.fnUntraced(function* () {
      const entries = yield* config.entries()
      yield* Ref.set(hooksRef, loadHooks(entries))
    })

    yield* reload()
    yield* ctx.event
      .subscribe({ types: ["config.updated"] })
      .pipe(
        Stream.runForEach(() =>
          reload().pipe(Effect.catchCause((cause) => Effect.logWarning("failed to reload config hooks", { cause }))),
        ),
        Effect.ignore,
        Effect.forkScoped({ startImmediately: true }),
      )

    const matching = (event: ConfigHook.Event, text: string) =>
      Ref.get(hooksRef).pipe(Effect.map((hooks) => hooks.filter((hook) => hook.info.event === event && hook.test(text))))

    const runAll = (event: ConfigHook.Event, text: string) =>
      Effect.gen(function* () {
        const hooks = yield* matching(event, text)
        if (hooks.length === 0) return
        const shell = yield* shellSelect.resolve({ priority: "config" })
        for (const hook of hooks) {
          yield* execute(hook, shell, processes, location).pipe(
            Effect.catchCause((cause) => Effect.logWarning("config hook failed", { hook: hook.key, cause })),
          )
        }
      })

    yield* ctx.shell.hook("create.before", (event) => runAll("shell.create.before", event.command))
    yield* ctx.session.hook("prompt", (event) => runAll("session.prompt", event.prompt.text))
    yield* ctx.session.hook("experimental.idle", (event) => runAll("session.idle", String(event.sessionID)))
    yield* ctx.tool.hook("execute.after", (event) => runAll("tool.execute.after", event.tool))
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        const hooks = yield* matching("tool.execute.before", event.tool)
        if (hooks.length === 0) return
        const shell = yield* shellSelect.resolve({ priority: "config" })
        for (const hook of hooks) {
          yield* execute(hook, shell, processes, location).pipe(
            Effect.mapError((error) => new Tool.Error({ message: error.message, error: error.cause })),
          )
        }
      }),
    )
  }),
})
