import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { AbsolutePath } from "@opencode/core/schema"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { MemoryPlugin } from "@opencode/core/plugin/memory"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { host } from "./host"

const it = testEffect(Watcher.testLayer)

const write = (file: string, content: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
  })

function emitAndWait(update: Watcher.Update) {
  return Effect.gen(function* () {
    const watcher = yield* Watcher.Test
    const bus = yield* Bus.Service
    const updated = yield* Deferred.make<void>()
    const fiber = yield* bus.subscribe(InstructionDiscovery.Event.Updated).pipe(
      Stream.runForEach(() => Deferred.succeed(updated, undefined).pipe(Effect.asVoid)),
      Effect.forkScoped,
    )
    yield* Effect.yieldNow
    yield* watcher.emit(update)
    yield* Deferred.await(updated).pipe(Effect.timeout("2 seconds"))
    yield* Fiber.interrupt(fiber)
  })
}

const layerFor = (project: string, config: string, home: string) => {
  const global = Global.Service.of({
    ...Global.make(),
    config,
    home,
    data: path.join(home, "data"),
    state: path.join(home, "state"),
    cache: path.join(home, "cache"),
    tmp: path.join(home, "tmp"),
    bin: path.join(home, "bin"),
    log: path.join(home, "log"),
    repos: path.join(home, "repos"),
  })
  const directory = AbsolutePath.make(project)
  return AppNodeBuilder.build(
    LayerNode.group([InstructionDiscovery.node, Bus.node, FSUtil.node, Global.node, Location.node]),
    [
      Global.node.replace(Layer.succeed(Global.Service, global)),
      Location.node.replace(
        Layer.succeed(
          Location.Service,
          Location.Service.of(location({ directory }, { projectDirectory: directory })),
        ),
      ),
    ],
  )
}

describe("MemoryPlugin", () => {
  it.live("injects user and project memory plus Cursor rules and reloads on changes", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const project = path.join(tmp.path, "project")
          const config = path.join(tmp.path, "config")
          const home = path.join(tmp.path, "home")
          const projectMemory = path.join(project, ".opencode", "memory", "MEMORY.md")
          const userMemory = path.join(config, "memory", "MEMORY.md")
          const projectRule = path.join(project, ".cursor", "rules", "style.mdc")
          const homeRules = path.join(home, ".cursorrules")
          yield* write(projectMemory, "# Memory\n\n- Project rule\n")
          yield* write(userMemory, "# Memory\n\n- User rule\n")
          yield* write(
            projectRule,
            ["---", "description: Style", "alwaysApply: true", "---", "", "- Prefer tabs", ""].join("\n"),
          )
          yield* write(homeRules, "- Home cursor rule\n")
          const layer = layerFor(project, config, home)

          yield* Effect.gen(function* () {
            yield* MemoryPlugin.Plugin.effect(host())
            const discovery = yield* InstructionDiscovery.Service
            const files = yield* discovery.list()
            expect(Array.isArray(files)).toBe(true)
            if (!Array.isArray(files)) return
            expect(files.map((file) => file.path)).toEqual(
              expect.arrayContaining([userMemory, projectMemory, projectRule, homeRules]),
            )
            expect(files.find((file) => file.path === projectMemory)?.content).toContain("Project rule")
            expect(files.find((file) => file.path === userMemory)?.content).toContain("User rule")
            expect(files.find((file) => file.path === projectRule)?.content).toContain("Prefer tabs")
            expect(files.find((file) => file.path === homeRules)?.content).toContain("Home cursor rule")

            yield* write(projectMemory, "# Memory\n\n- Updated project rule\n")
            yield* emitAndWait({ path: projectMemory, type: "update" })
            const updated = yield* discovery.list()
            expect(Array.isArray(updated)).toBe(true)
            if (!Array.isArray(updated)) return
            expect(updated.find((file) => file.path === projectMemory)?.content).toContain("Updated project rule")
          }).pipe(Effect.provide(layer))
        }),
      ),
    ),
  )

  it.live("skips corrupt memory stores while still injecting valid sources", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const project = path.join(tmp.path, "project")
          const config = path.join(tmp.path, "config")
          const home = path.join(tmp.path, "home")
          const projectMemory = path.join(project, ".opencode", "memory", "MEMORY.md")
          const userMemory = path.join(config, "memory", "MEMORY.md")
          const cursorRule = path.join(project, ".cursor", "rules", "style.mdc")
          yield* write(projectMemory, "corrupt\n")
          yield* write(userMemory, "# Memory\n\n- User rule\n")
          yield* write(cursorRule, "- Cursor rule\n")
          const layer = layerFor(project, config, home)

          yield* Effect.gen(function* () {
            yield* MemoryPlugin.Plugin.effect(host())
            const discovery = yield* InstructionDiscovery.Service
            const files = yield* discovery.list()
            expect(Array.isArray(files)).toBe(true)
            if (!Array.isArray(files)) return
            expect(files.map((file) => file.path)).not.toContain(projectMemory)
            expect(files.map((file) => file.path)).toContain(userMemory)
            expect(files.map((file) => file.path)).toContain(cursorRule)
          }).pipe(Effect.provide(layer))
        }),
      ),
    ),
  )
})
