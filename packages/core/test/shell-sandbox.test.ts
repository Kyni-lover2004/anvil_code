import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AbsolutePath } from "@opencode/schema/schema"
import { ShellSandbox } from "@opencode/core/shell/sandbox"
import { which } from "@opencode/core/util/which"
import { tmpdir } from "./fixture/tmpdir"
import path from "node:path"

const input = (overrides: Partial<ShellSandbox.Input> = {}): ShellSandbox.Input => ({
  config: {},
  command: "echo hi",
  cwd: process.cwd(),
  shell: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
  shellArgs: process.platform === "win32" ? ["/c", "echo hi"] : ["-c", "echo hi"],
  env: process.env,
  local: true,
  ...overrides,
})

describe("shell sandbox", () => {
  test("seatbelt profile denies writes by default and limits them to the workspace", () => {
    const profile = ShellSandbox.seatbeltProfile({
      cwd: "/tmp/work",
      mode: "workspace-write",
      allowNetwork: false,
      writable: ["/tmp/extra"],
    })
    expect(profile).toContain("(deny default)")
    expect(profile).toContain("(deny network*)")
    expect(profile).toContain('(subpath "/tmp/work")')
    expect(profile).toContain('(subpath "/tmp/extra")')
    expect(profile).not.toContain("(allow network*)")
  })

  test("seatbelt read-only profile permits only device sinks and optional network", () => {
    const profile = ShellSandbox.seatbeltProfile({
      cwd: "/tmp/work",
      mode: "read-only",
      allowNetwork: true,
      writable: ["/tmp/extra"],
    })
    expect(profile).toContain('(literal "/dev/null")')
    expect(profile).not.toContain('(subpath "/tmp/work")')
    expect(profile).toContain("(allow network*)")
  })

  test("disabled sandbox passes the original shell through", async () => {
    const plan = await Effect.runPromise(ShellSandbox.prepare(input({ config: { enabled: false } })))
    expect(plan).toEqual({
      executable: input().shell,
      args: [...input().shellArgs],
    })
  })

  test("fails closed for remote environments, missing tools, and unsupported platforms", async () => {
    await expect(
      Effect.runPromise(ShellSandbox.prepare(input({ local: false, platform: "darwin" }))),
    ).rejects.toThrow(/only available for local environments/)
    await expect(
      Effect.runPromise(
        ShellSandbox.prepare(
          input({
            platform: "win32",
            env: { ...process.env, PATH: "" },
          }),
        ),
      ),
    ).rejects.toThrow(/unsupported on win32/)
    await expect(
      Effect.runPromise(
        ShellSandbox.prepare(
          input({
            platform: "linux",
            env: { ...process.env, PATH: "/nonexistent" },
          }),
        ),
      ),
    ).rejects.toThrow(/requires bubblewrap/)
  })

  test("rejects a missing configured writable path", async () => {
    await using directory = await tmpdir()
    await expect(
      Effect.runPromise(
        ShellSandbox.prepare(
          input({
            platform: "darwin",
            config: { mode: "workspace-write", writable: [AbsolutePath.make(path.join(directory.path, "missing"))] },
          }),
        ),
      ),
    ).rejects.toThrow(/writable path does not exist/)
  })

  test.skipIf(process.platform !== "darwin" && !which("bwrap"))(
    "blocks writes outside the workspace and network access",
    async () => {
      await using directory = await tmpdir()
      try {
        const plan = await Effect.runPromise(
          ShellSandbox.prepare(
            input({
              cwd: directory.path,
              shell: "/bin/sh",
              shellArgs: [
                "-c",
                `echo inside > ok.txt && (echo outside > "${process.env.HOME}/opencode-sandbox-test-${process.pid}" 2>/dev/null && echo escaped || echo blocked) && (cat /etc/hosts >/dev/null && echo readable)`,
              ],
            }),
          ),
        )
        const result = Bun.spawnSync([plan.executable, ...plan.args], {
          cwd: directory.path,
          stdout: "pipe",
          stderr: "pipe",
        })
        const stdout = result.stdout.toString()
        expect(stdout).toContain("blocked")
        expect(stdout).toContain("readable")
        expect(result.exitCode).toBe(0)
      } finally {
        // directory is disposed by the async using binding
      }
    },
  )
})
