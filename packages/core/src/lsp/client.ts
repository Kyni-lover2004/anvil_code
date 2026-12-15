export * as LspClient from "./client.js"

import { Cause, Deferred, Duration, Effect, Exit, Option, Queue, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { isRecord } from "@opencode/util/record"
import { Environment } from "../environment/index.js"

/** Mirrors MCP stdio: escalate SIGTERM to SIGKILL after this long. */
const FORCE_KILL_AFTER = Duration.seconds(2)
const OUTGOING_CAPACITY = 64
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const INITIALIZE_TIMEOUT = Duration.seconds(15)

const severities = ["error", "warning", "information", "hint"] as const

export interface Diagnostic {
  /** 1-based. */
  readonly line: number
  /** 1-based. */
  readonly character: number
  readonly severity: (typeof severities)[number]
  readonly message: string
  readonly source: string | undefined
}

export interface Options {
  /** Server name, for logs and error attribution. */
  readonly name: string
  readonly command: ReadonlyArray<string>
  /** Where the server runs; its spawner starts the process beside its files. */
  readonly environment: Environment.Interface
  readonly cwd: string
  readonly env?: Record<string, string>
  readonly initialization?: Record<string, unknown>
  readonly rootUri: string
  /** The languageId for a document URI, which didOpen requires. */
  readonly languageId: (uri: string) => string
  readonly onDiagnostics: (uri: string, diagnostics: ReadonlyArray<Diagnostic>) => void
}

export class StartError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LspClient.StartError"
  }
}

export interface Client {
  readonly notify: (method: string, params: unknown) => Effect.Effect<void, Error>
  /** didOpen the first time a URI is sent, then didChange and didSave, with full-text sync. */
  readonly document: (uri: string, text: string) => Effect.Effect<void, Error>
}

/** A JSON-RPC message frame, headered by its byte length as LSP requires. */
const frame = (message: unknown) => {
  const body = JSON.stringify(message)
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}

const separator = (data: Uint8Array) => {
  for (let at = 0; at + 3 < data.length; at++) {
    if (data[at] === 13 && data[at + 1] === 10 && data[at + 2] === 13 && data[at + 3] === 10) return at
  }
  return -1
}

const contentLength = (headers: string) => {
  for (const header of headers.split("\r\n")) {
    const match = /^content-length:\s*([0-9]+)$/i.exec(header.trim())
    if (match) return Number(match[1])
  }
  return undefined
}

/** One published diagnostic, or none when the server sent nothing that reads as one. */
const diagnostic = (raw: unknown): ReadonlyArray<Diagnostic> => {
  if (!isRecord(raw) || typeof raw.message !== "string" || raw.message === "") return []
  const start = isRecord(raw.range) && isRecord(raw.range.start) ? raw.range.start : undefined
  const severity =
    typeof raw.severity === "number" && raw.severity >= 1 && raw.severity <= 4
      ? severities[raw.severity - 1]
      : undefined
  return [
    {
      line: (typeof start?.line === "number" ? start.line : 0) + 1,
      character: (typeof start?.character === "number" ? start.character : 0) + 1,
      severity: severity ?? "error",
      message: raw.message,
      source: typeof raw.source === "string" ? raw.source : undefined,
    },
  ]
}

/**
 * A language server over stdio, spawned where its files live. The process is acquired in the calling
 * scope: closing that scope kills it, so the client's lifetime is its caller's.
 */
export const make = Effect.fnUntraced(function* (options: Options) {
  const [command, ...args] = options.command
  if (command === undefined) return yield* Effect.fail(new StartError(`${options.name} has no command to run`))
  const outgoing = yield* Queue.bounded<string, Cause.Done>(OUTGOING_CAPACITY)
  const pending = new Map<number, Deferred.Deferred<unknown, Error>>()
  const versions = new Map<string, number>()
  const decoder = new TextDecoder()
  let buffer: Uint8Array = new Uint8Array(0)
  let nextID = 1

  const offer = (message: unknown) =>
    Queue.offer(outgoing, frame(message)).pipe(
      Effect.flatMap((offered) => (offered ? Effect.void : Effect.fail(new Error(`${options.name} is closed`)))),
    )

  // A dispatch runs from the reader fiber, outside any Effect runtime; offers need no context.
  const run = (effect: Effect.Effect<void, Error>) => Effect.runPromise(effect).catch(() => undefined)

  const dispatch = (message: unknown) => {
    if (!isRecord(message)) return
    if (typeof message.method === "string") {
      // A server request is answered, not dropped, so probes like workspace/configuration cannot hang it.
      if (typeof message.id === "number" || typeof message.id === "string")
        run(offer({ jsonrpc: "2.0" as const, id: message.id, result: null }))
      if (message.method === "textDocument/publishDiagnostics" && isRecord(message.params))
        options.onDiagnostics(
          typeof message.params.uri === "string" ? message.params.uri : "",
          Array.isArray(message.params.diagnostics) ? message.params.diagnostics.flatMap(diagnostic) : [],
        )
      return
    }
    if (typeof message.id === "number") {
      const deferred = pending.get(message.id)
      if (deferred === undefined) return
      pending.delete(message.id)
      // From the stdout fiber, outside any Effect runtime: only the unsafe setter settles a wait.
      Deferred.doneUnsafe(
        deferred,
        isRecord(message.error)
          ? Exit.fail(new Error(typeof message.error.message === "string" ? message.error.message : "request failed"))
          : Exit.succeed(message.result),
      )
    }
  }

  // Pipe reads hand out fresh buffers, so the keep of an incomplete frame is copied and views are safe.
  const feed = (chunk: Uint8Array) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([Buffer.from(buffer), Buffer.from(chunk)])
    while (true) {
      const at = separator(buffer)
      if (at === -1) {
        if (buffer.length > MAX_FRAME_BYTES) reset()
        return
      }
      const length = contentLength(decoder.decode(buffer.subarray(0, at)))
      if (length === undefined || length < 0 || length > MAX_FRAME_BYTES) {
        reset()
        return
      }
      const start = at + 4
      if (buffer.length < start + length) return
      const body = decoder.decode(buffer.subarray(start, start + length))
      buffer = buffer.subarray(start + length)
      let message: unknown
      try {
        message = JSON.parse(body)
      } catch {
        continue
      }
      dispatch(message)
    }
  }

  // A broken stream fails every pending request at once instead of leaving each one waiting.
  const reset = () => {
    buffer = new Uint8Array(0)
    for (const id of [...pending.keys()]) {
      const deferred = pending.get(id)
      pending.delete(id)
      Deferred.doneUnsafe(deferred!, Exit.fail(new Error(`${options.name} closed its connection`)))
    }
  }

  const handle = yield* options.environment.spawner
    .spawn(
      ChildProcess.make(command, args, {
        cwd: options.cwd,
        env: options.env ?? {},
        extendEnv: true,
        stdin: { stream: Stream.encodeText(Stream.fromQueue(outgoing)), endOnDone: true },
        stdout: "pipe",
        stderr: "pipe",
        forceKillAfter: FORCE_KILL_AFTER,
      }),
    )
    .pipe(
      Effect.mapError(
        (error) =>
          new StartError(
            `Unable to start ${options.name}: ${error instanceof Error ? error.message : String(error)}`,
          ),
      ),
    )

  yield* Effect.forkScoped(
    handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((output) =>
        output.trim() === ""
          ? Effect.void
          : Effect.logDebug("language server stderr", { server: options.name, output }),
      ),
      Effect.ignore,
    ),
  )
  yield* Effect.forkScoped(
    handle.stdout.pipe(
      Stream.runForEach((chunk) => Effect.sync(() => feed(chunk))),
      Effect.ignore,
      Effect.tapCause((cause) =>
        Effect.logDebug("language server stdout ended", { server: options.name, cause: Cause.squash(cause) }),
      ),
    ),
  )

  const request = (method: string, params: unknown, timeout: Duration.Duration) =>
    Effect.gen(function* () {
      const id = nextID++
      const deferred = yield* Deferred.make<unknown, Error>()
      pending.set(id, deferred)
      yield* offer({ jsonrpc: "2.0" as const, id, method, params })
      const answered = yield* Deferred.await(deferred).pipe(Effect.timeoutOption(timeout))
      if (Option.isNone(answered)) {
        pending.delete(id)
        return yield* Effect.fail(new Error(`${options.name} did not answer ${method} in time`))
      }
      return answered.value
    })

  yield* request(
    "initialize",
    {
      processId: null,
      rootUri: options.rootUri,
      capabilities: { textDocument: { synchronization: { dynamicRegistration: false, didSave: true } } },
      initializationOptions: options.initialization ?? {},
    },
    INITIALIZE_TIMEOUT,
  ).pipe(Effect.mapError((error) => new StartError(`${options.name} did not initialize: ${error.message}`)))
  yield* offer({ jsonrpc: "2.0" as const, method: "initialized" })

  return {
    notify: (method, params) => offer({ jsonrpc: "2.0" as const, method, params }),
    document: (uri: string, text: string) =>
      Effect.gen(function* () {
        const version = (versions.get(uri) ?? 0) + 1
        versions.set(uri, version)
        yield* offer(
          version === 1
            ? {
                jsonrpc: "2.0" as const,
                method: "textDocument/didOpen",
                params: { textDocument: { uri, languageId: options.languageId(uri), text, version } },
              }
            : {
                jsonrpc: "2.0" as const,
                method: "textDocument/didChange",
                params: { textDocument: { uri, version }, contentChanges: [{ text }] },
              },
        )
        yield* offer({
          jsonrpc: "2.0" as const,
          method: "textDocument/didSave",
          params: { textDocument: { uri }, text },
        })
        }),
  } satisfies Client
})
