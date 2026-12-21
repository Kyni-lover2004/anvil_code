import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"
import { ServiceConfig } from "../src/services/service-config"

test("Anvil and stock services cannot share the same default endpoint", () => {
  for (const os of ["win32", "darwin"] as const) {
    expect(ServiceConfig.defaultPort("anvil", os)).toBe(29089)
    expect(ServiceConfig.defaultPort("anvil", os)).not.toBe(ServiceConfig.defaultPort("latest", os))
  }
  expect(ServiceConfig.filename("anvil")).toBe("service-anvil.json")
})

test("compiled Anvil ignores inherited OpenCode paths and only writes Anvil project config", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "opencode.json"), "{}")
  const probe = Bun.spawn({
    cmd: [
      process.execPath,
      "--define",
      'OPENCODE_CHANNEL="anvil"',
      "-e",
      `
      import { Global } from "@opencode/util/global"
      import { configDirectory, configNames, projectDirectory } from "@opencode/util/profile"
      import { Env } from "./src/env"
      import { databasePath } from "./src/database-path"
      import { resolveConfigPath } from "./src/commands/handlers/mcp/add"
      const { config, data, cache, state } = Global.Path
      console.log(JSON.stringify({config, data, cache, state, db: databasePath(data), configNames,
        password: Env.passwordName, leaked: Env.session().ANVIL_PASSWORD,
        override: configDirectory(), projectDirectory, mcp: await resolveConfigPath(process.env.XDG_CONFIG_HOME)}))
    `,
    ],
    cwd: path.join(import.meta.dir, ".."),
    env: {
      ...process.env,
      XDG_CONFIG_HOME: tmp.path,
      XDG_DATA_HOME: tmp.path,
      XDG_CACHE_HOME: tmp.path,
      XDG_STATE_HOME: tmp.path,
      ANVIL_PASSWORD: "fixture",
      OPENCODE_CONFIG_DIR: "/other",
      OPENCODE_DB: "/other/opencode.db",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const output = await new Response(probe.stdout).text()
  expect(await probe.exited, await new Response(probe.stderr).text()).toBe(0)
  const root = path.join(tmp.path, "anvil-code")
  expect(JSON.parse(output)).toEqual({
    config: root,
    data: root,
    cache: root,
    state: root,
    db: path.join(root, "opencode.db"),
    password: "ANVIL_PASSWORD",
    projectDirectory: ".anvil",
    configNames: ["anvil.json", "anvil.jsonc"],
    mcp: path.join(tmp.path, "anvil.json"),
  })
})
