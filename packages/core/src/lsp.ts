export * as Lsp from "./lsp.js"

import { ConfigLSP } from "@opencode/schema/config/lsp"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"
import { Cause, Context, Deferred, Duration, Effect, Exit, Layer, Scope } from "effect"
import { Config } from "./config.js"
import { Environment } from "./environment/index.js"
import { FileAccess } from "./file-access.js"
import { FileMutation } from "./file-mutation.js"
import { Location } from "./location.js"
import { LspClient } from "./lsp/client.js"

/** How long a report waits for a server to publish diagnostics before returning what it already has. */
export const REPORT_TIMEOUT = Duration.seconds(2)
/** Diagnostics a tool output shows before the rest are summarized away. */
export const MAX_TOOL_DIAGNOSTICS = 20

export interface Interface {
  /**
   * Notify the configured language servers watching a file of its current text, then report the
   * diagnostics they publish for it. Undefined when no server watches the file, so callers stay
   * silent without configuration. Never fails: a broken server is logged, not raised.
   */
  readonly report: (target: FileAccess.Target) => Effect.Effect<ReadonlyArray<LspClient.Diagnostic> | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Lsp") {}

const languageIds: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
  ".json": "json",
  ".md": "markdown",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".rb": "ruby",
  ".java": "java",
  ".kt": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".css": "css",
  ".html": "html",
  ".toml": "toml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".sh": "shellscript",
}

const languageId = (uri: string) => {
  const extension = path.extname(fileURLToPath(uri)).toLowerCase()
  return languageIds[extension] ?? (extension.slice(1) || "plaintext")
}

/** An extension without its leading dot, lowercased, as config extensions are written. */
const normal = (extension: string) => extension.toLowerCase().replace(/^\./, "")

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    // The location scope owns the servers: a client forks from here, so it dies with the layer even
    // though only the report that started it ever holds the forked scope.
    const root = yield* Scope.fork(yield* Effect.scope)
    type Slot = { readonly key: string; readonly scope: Scope.Closeable; readonly client?: LspClient.Client }
    const slots = new Map<string, Slot>()
    const published = new Map<string, ReadonlyArray<LspClient.Diagnostic>>()
    const waiting = new Map<string, Deferred.Deferred<void>>()

    const onDiagnostics = (uri: string, diagnostics: ReadonlyArray<LspClient.Diagnostic>) => {
      published.set(uri, diagnostics)
      const deferred = waiting.get(uri)
      if (deferred === undefined) return
      waiting.delete(uri)
      // A publish arrives on the server's stdout fiber, outside any Effect runtime.
      Deferred.doneUnsafe(deferred, Exit.succeed(undefined))
    }

    /** An enabled server entry with no extensions takes every file; with extensions, only the ones it lists. */
    const matches = (entry: typeof ConfigLSP.Entry.Type, extension: string): entry is ConfigLSP.Server => {
      if (entry.disabled === true) return false
      if (!("command" in entry)) return false
      return entry.extensions === undefined || entry.extensions.some((listed) => normal(listed) === extension)
    }

    const start = Effect.fn("Lsp.start")(function* (name: string, entry: ConfigLSP.Server) {
      const key = JSON.stringify(entry)
      const slot = slots.get(name)
      if (slot !== undefined) {
        if (slot.key === key) return slot.client
        // The config changed under this name: the old server stops, the new one takes its place.
        slots.delete(name)
        yield* Scope.close(slot.scope, Exit.void)
      }
      const scope = yield* Scope.fork(root)
      const started = yield* LspClient.make({
        name,
        command: entry.command,
        cwd: location.directory,
        env: entry.env,
        initialization: entry.initialization,
        environment,
        rootUri: pathToFileURL(location.directory).href,
        languageId,
        onDiagnostics,
      }).pipe(Scope.provide(scope), Effect.exit)
      if (Exit.isSuccess(started)) {
        slots.set(name, { key, scope, client: started.value })
        return started.value
      }
      // The failed slot stays cached, so a broken server costs one attempt per config, not per write.
      slots.set(name, { key, scope })
      yield* Scope.close(scope, Exit.void)
      yield* Effect.logError("language server failed to start", {
        server: name,
        command: entry.command,
        error: Cause.squash(started.cause),
      })
      return undefined
    })

    const report = Effect.fn("Lsp.report")(function* (target: FileAccess.Target) {
      // Servers run beside their files, so a workspace-backed location reports from its own host.
      if (!target.environment.local) return undefined
      const selection = Config.latest(yield* config.entries(), "lsp")
      if (typeof selection !== "object" || selection === null) return undefined
      const extension = normal(path.extname(target.absolute))
      const matching = Object.entries(selection).flatMap(([name, entry]) =>
        matches(entry, extension) ? [[name, entry] as const] : [],
      )
      if (matching.length === 0) return undefined
      const content = yield* FileMutation.readText(target.environment.files, target.absolute).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      if (content === undefined) return undefined
      const uri = pathToFileURL(target.absolute).href
      const collected: LspClient.Diagnostic[] = []
      let started = 0
      for (const [name, entry] of matching) {
        const client = yield* start(name, entry)
        if (client === undefined) continue
        started++
        const deferred = yield* Deferred.make<void>()
        waiting.set(uri, deferred)
        // A publish from an earlier report of this URI must not read as this one's answer.
        published.delete(uri)
        yield* client.document(uri, content.text).pipe(
          Effect.catch((error) =>
            Effect.logError("language server notification failed", { server: name, error: error.message }).pipe(
              Effect.asVoid,
            ),
          ),
        )
        // The first publish after the notify settles the wait; a silent server just returns its last state.
        yield* Deferred.await(deferred).pipe(Effect.timeoutOption(REPORT_TIMEOUT), Effect.ignore)
        waiting.delete(uri)
        collected.push(...(published.get(uri) ?? []))
      }
      // A server that cannot start watches nothing, so its file reads as unconfigured.
      return started === 0 ? undefined : collected
    })

    return Service.of({ report })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, Environment.node, Location.node],
})

/** Tool-facing rendering of diagnostics, or undefined when there is nothing to show. */
export const section = (file: string, diagnostics: ReadonlyArray<LspClient.Diagnostic>) => {
  if (diagnostics.length === 0) return undefined
  const shown = diagnostics.slice(0, MAX_TOOL_DIAGNOSTICS)
  return [
    `Language diagnostics for ${file}:`,
    ...shown.map(
      (diagnostic) =>
        `${diagnostic.line}:${diagnostic.character} ${diagnostic.severity}: ${diagnostic.message}` +
        (diagnostic.source === undefined ? "" : ` (${diagnostic.source})`),
    ),
    ...(diagnostics.length > shown.length ? [`${diagnostics.length - shown.length} more diagnostics not shown`] : []),
  ].join("\n")
}
