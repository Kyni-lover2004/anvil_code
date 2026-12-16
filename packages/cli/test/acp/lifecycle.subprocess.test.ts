import { describe, expect, test } from "bun:test"
import { createAcpFixture, initialize } from "./subprocess"

function errorCode(message: Record<string, unknown>) {
  const error = message.error
  return error && typeof error === "object" && "code" in error ? error.code : undefined
}

describe.concurrent("acp lifecycle subprocess", () => {
  test("stdin EOF exits cleanly", async () => {
    await using fixture = await createAcpFixture()
    const acp = fixture.spawn()
    await initialize(acp)
    expect(await acp.close()).toBe(0)
  }, 60_000)

  test("malformed JSON and unknown methods return JSON-RPC errors and keep serving", async () => {
    await using fixture = await createAcpFixture()
    const acp = fixture.spawn()
    await initialize(acp)
    await acp.writeRaw("{not json}\n")
    const parseError = await acp.waitForMessage(
      (message) => errorCode(message) === -32700,
      "parse error response",
    )
    expect(parseError).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } })

    await acp.writeRaw('{"jsonrpc":"1.0","id":9001,"method":"initialize","params":{}}\n')
    const invalidRequest = await acp.waitForMessage(
      (message) => errorCode(message) === -32600,
      "invalid request response",
    )
    expect(invalidRequest).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } })

    const unknown = await acp.request("does/not/exist", {})
    expect(unknown.error).toMatchObject({ code: -32601 })
    const invalidParams = await acp.request("session/new", { cwd: 17, mcpServers: [] })
    expect(invalidParams.error).toMatchObject({ code: -32602 })
    expect((await initialize(acp)).protocolVersion).toBe(1)
    expect(await acp.close()).toBe(0)
  }, 60_000)

  test("an oversized incoming message stops the agent with a clear error", async () => {
    await using fixture = await createAcpFixture()
    const acp = fixture.spawn()
    await initialize(acp)
    const params = { x: "a".repeat(32 * 1024 * 1024) }
    const oversized = `${JSON.stringify({ jsonrpc: "2.0", id: 9002, method: "initialize", params })}\n`
    await acp.writeRaw(oversized).catch(() => undefined)
    expect(await acp.exited).toBe(1)
    await acp[Symbol.asyncDispose]()
    expect(acp.stderr()).toContain("opencode acp: incoming message exceeded the 32 MiB limit")
  }, 60_000)

  // The private server is found with `pgrep`, which Windows lacks.
  const testOutsideWindows = process.platform === "win32" ? test.skip : test
  testOutsideWindows(
    "exits when the private server process dies (https://github.com/anomalyco/opencode/issues/51716)",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const servers = Bun.spawnSync(["pgrep", "-P", String(acp.pid)])
        .stdout.toString()
        .split("\n")
        .filter(Boolean)
        .map(Number)
      expect(servers).toHaveLength(1)

      process.kill(servers[0], "SIGKILL")

      expect(await acp.exited).toBe(1)
      await acp[Symbol.asyncDispose]()
      expect(acp.stderr()).toContain("opencode acp: server exited unexpectedly (signal SIGKILL)")
    },
    60_000,
  )
})
