import { expect } from "bun:test"
import { Effect, Exit, Fiber, Layer, Option, Queue, Scope } from "effect"
import { Socket } from "effect/socket"
import { TestClock } from "effect/testing"
import { it } from "../../core/test/lib/effect"
import { type Outbound, runPtySocket, ShutdownSockets, shutdownLayer } from "../src/handlers/pty-socket"

const connection = Effect.gen(function* () {
  const inbound = yield* Queue.unbounded<string | Uint8Array, Socket.SocketError>()
  const outbox = yield* Queue.unbounded<Outbound>()
  const state = {
    opened: false,
    detached: false,
    received: [] as Array<string | Uint8Array>,
    written: [] as Outbound[],
  }
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Queue.take(inbound).pipe(Effect.map((message) => [message] as const)),
      upgrade: Socket.SocketUpgradeError.unsupported,
    }),
    writer: Effect.succeed({
      write: (chunk) => Effect.sync(() => void state.written.push(chunk)),
      writeAll: (chunks) => Effect.sync(() => void state.written.push(...chunks)),
    }),
  })
  const run = runPtySocket({
    socket,
    outbox,
    onOpen: Effect.sync(() => {
      state.opened = true
    }),
    onMessage: (message) =>
      Effect.sync(() => {
        expect(state.opened).toBeTrue()
        state.received.push(message)
      }),
    detach: () => {
      state.detached = true
    },
  })
  return { inbound, outbox, state, run }
})

const fail = (reason: Socket.SocketError["reason"]) => new Socket.SocketError({ reason })

it.live("delivers input in order and detaches when the client closes", () =>
  Effect.gen(function* () {
    const pty = yield* connection
    yield* Queue.offerAll(pty.inbound, ["a", "b"])
    yield* Queue.fail(pty.inbound, fail(new Socket.SocketCloseError({ code: 1000 })))

    expect(yield* Effect.exit(pty.run)).toEqual(Exit.void)
    expect(pty.state.received).toEqual(["a", "b"])
    expect(pty.state.detached).toBeTrue()
  }),
)

it.live("writes queued output through the close frame and detaches", () =>
  Effect.gen(function* () {
    const pty = yield* connection
    const close = new Socket.CloseEvent(1000)
    yield* Queue.offerAll(pty.outbox, ["output", close, "after close"])

    expect(yield* Effect.exit(pty.run)).toEqual(Exit.void)
    expect(pty.state.written).toEqual(["output", close])
    expect(pty.state.detached).toBeTrue()
  }),
)

it.live("detaches when the socket fails while the outbox drain is blocked", () =>
  Effect.gen(function* () {
    const pty = yield* connection
    yield* Queue.fail(pty.inbound, fail(new Socket.SocketReadError({ cause: new Error("reset") })))

    expect(Exit.hasDies(yield* Effect.exit(pty.run))).toBeTrue()
    expect(pty.state.detached).toBeTrue()
  }),
)

it.live("detaches when interrupted", () =>
  Effect.gen(function* () {
    const pty = yield* connection
    const fiber = yield* Effect.forkChild(pty.run, { startImmediately: true })
    yield* Fiber.interrupt(fiber)

    expect(pty.state.opened).toBeTrue()
    expect(pty.state.detached).toBeTrue()
  }),
)

// A reverse proxy drops a WebSocket that carries nothing for its read timeout, so a quiet terminal needs traffic.
it.effect("writes the keepalive frame only while no other output was written for its interval", () =>
  Effect.gen(function* () {
    const outbox = yield* Queue.unbounded<Outbound>()
    const written: Outbound[] = []
    const socket = Socket.make({
      reader: Effect.succeed({ pull: Effect.never, upgrade: Socket.SocketUpgradeError.unsupported }),
      writer: Effect.succeed({
        write: (chunk) => Effect.sync(() => void written.push(chunk)),
        writeAll: (chunks) => Effect.sync(() => void written.push(...chunks)),
      }),
    })
    const fiber = yield* Effect.forkChild(
      runPtySocket({
        socket,
        outbox,
        onMessage: () => Effect.void,
        detach: () => {},
        keepalive: { frame: "keepalive", interval: "20 seconds" },
      }),
      { startImmediately: true },
    )

    yield* TestClock.adjust("19 seconds")
    expect(written).toEqual([])
    yield* TestClock.adjust("1 second")
    expect(written).toEqual(["keepalive"])

    yield* TestClock.adjust("10 seconds")
    yield* Queue.offer(outbox, "output")
    yield* Effect.yieldNow
    yield* TestClock.adjust("19 seconds")
    expect(written).toEqual(["keepalive", "output"])
    yield* TestClock.adjust("1 second")
    expect(written).toEqual(["keepalive", "output", "keepalive"])

    yield* Fiber.interrupt(fiber)
  }),
)

it.effect("closes tracked sockets with 1012 when the server shuts down", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const holdScope = yield* Scope.make()
    const services = yield* Layer.buildWithScope(shutdownLayer, scope)
    const outbox = yield* Queue.unbounded<Outbound>()
    yield* Effect.gen(function* () {
      const sockets = yield* ShutdownSockets
      yield* sockets.hold(outbox)
    }).pipe(Effect.provide(services), Effect.provideService(Scope.Scope, holdScope))
    expect(yield* Queue.poll(outbox)).toEqual(Option.none())
    yield* Scope.close(scope, Exit.void)
    expect(yield* Queue.take(outbox)).toEqual(new Socket.CloseEvent(1012, "server stopping"))
  }),
)

it.effect("stops tracking a socket once its own scope closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const services = yield* Layer.buildWithScope(shutdownLayer, scope)
    const outbox = yield* Queue.unbounded<Outbound>()
    yield* Effect.gen(function* () {
      const sockets = yield* ShutdownSockets
      yield* Effect.scoped(sockets.hold(outbox))
    }).pipe(Effect.provide(services))
    yield* Scope.close(scope, Exit.void)
    expect(yield* Queue.poll(outbox)).toEqual(Option.none())
  }),
)
