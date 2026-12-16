export * as ShellSandbox from "./sandbox.js"

import { existsSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { AppProcess } from "@opencode/util/process"
import type { ConfigSandbox } from "@opencode/schema/config/sandbox"
import { which } from "../util/which.js"

export interface Input {
  readonly config: typeof ConfigSandbox.Info.Type
  readonly command: string
  readonly cwd: string
  readonly shell: string
  readonly shellArgs: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
  readonly local: boolean
  readonly platform?: NodeJS.Platform
}

export interface Plan {
  readonly executable: string
  readonly args: string[]
}

const fail = (input: Input, message: string) =>
  Effect.fail(new AppProcess.AppProcessError({ command: input.command, cause: new Error(message) }))

const real = (value: string) => {
  const resolved = path.resolve(value)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

const unique = (values: ReadonlyArray<string>) => [...new Set(values)]

export const seatbeltProfile = (input: {
  readonly cwd: string
  readonly mode: "workspace-write" | "read-only"
  readonly allowNetwork: boolean
  readonly writable: readonly string[]
}) => {
  const quote = (value: string) => JSON.stringify(value)
  const writes =
    input.mode === "read-only"
      ? ['(literal "/dev/null")', '(literal "/dev/tty")']
      : [
          '(literal "/dev/null")',
          '(literal "/dev/tty")',
          ...[
            ...new Set([
              real(input.cwd),
              real(os.tmpdir()),
              "/private/tmp",
              "/tmp",
              ...input.writable.map(real),
            ]),
          ].map((entry) => `(subpath ${quote(entry)})`),
        ]
  return [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow signal)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read*)",
    `(allow file-write* ${writes.join(" ")})`,
    ...(input.allowNetwork ? ["(allow network*)"] : ["(deny network*)"]),
    "",
  ].join("\n")
}

const basePlan = (input: Input): Effect.Effect<Plan, AppProcess.AppProcessError> => {
  const platform = input.platform ?? process.platform
  const mode = input.config.mode ?? "workspace-write"
  const allowNetwork = input.config.allow_network === true
  const writable = unique((input.config.writable ?? []).map(real))
  if (!input.local) return fail(input, "shell sandbox is only available for local environments")
  if (platform === "darwin") {
    const executable =
      which("sandbox-exec", input.env as NodeJS.ProcessEnv) ??
      (existsSync("/usr/bin/sandbox-exec") ? "/usr/bin/sandbox-exec" : null)
    if (!executable) return fail(input, "shell sandbox requires sandbox-exec, which was not found")
    if (mode === "workspace-write") {
      const missing = writable.find((entry) => !existsSync(entry))
      if (missing) return fail(input, `shell sandbox writable path does not exist: ${missing}`)
    }
    const profile = seatbeltProfile({ cwd: input.cwd, mode, allowNetwork, writable })
    return Effect.succeed({
      executable,
      args: ["-p", profile, input.shell, ...input.shellArgs],
    })
  }
  if (platform === "linux") {
    const executable = which("bwrap", input.env as NodeJS.ProcessEnv)
    if (!executable) return fail(input, "shell sandbox requires bubblewrap (bwrap), which was not found")
    if (mode === "workspace-write") {
      const missing = writable.find((entry) => !existsSync(entry))
      if (missing) return fail(input, `shell sandbox writable path does not exist: ${missing}`)
    }
    const args = [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--die-with-parent",
      "--new-session",
      "--chdir",
      input.cwd,
    ]
    if (mode === "workspace-write") {
      args.push("--bind", real(input.cwd), input.cwd)
      for (const entry of writable) args.push("--bind", entry, entry)
      args.push("--tmpfs", "/tmp")
    }
    if (!allowNetwork) args.push("--unshare-net")
    args.push("--", input.shell, ...input.shellArgs)
    return Effect.succeed({ executable, args })
  }
  return fail(input, `shell sandbox is unsupported on ${platform}`)
}

/**
 * Builds the wrapper command for a configured shell sandbox. Fails closed:
 * missing sandbox executables, missing writable paths, remote targets, and
 * unsupported platforms all fail instead of running the command unsandboxed.
 */
export const prepare = (input: Input): Effect.Effect<Plan, AppProcess.AppProcessError> => {
  if (input.config.enabled === false) return Effect.succeed({ executable: input.shell, args: [...input.shellArgs] })
  return basePlan(input)
}
