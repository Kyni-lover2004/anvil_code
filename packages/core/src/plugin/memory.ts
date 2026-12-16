export * as MemoryPlugin from "./memory.js"

import { define } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import path from "path"
import { Effect, FiberMap, PubSub, Stream } from "effect"
import { Watcher } from "../filesystem/watcher.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Location } from "../location.js"
import * as Memory from "../memory.js"
import { MemoryCompatibility } from "../memory/compatibility.js"

export function rootsFor(
  location: Pick<Location.Interface, "project">,
  global: Pick<Global.Interface, "config" | "home">,
): Memory.Roots {
  return {
    projectDirectory: location.project.directory,
    configDirectory: global.config,
    home: global.home,
  }
}

export const Plugin = define({
  id: "opencode.memory",
  effect: Effect.fn("MemoryPlugin")(function* (ctx) {
    const discovery = yield* InstructionDiscovery.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const watcher = yield* Watcher.Service
    const roots = rootsFor(location, global)
    const stores = [Memory.storeFor("user", roots), Memory.storeFor("project", roots)]
    const loaded: { files: InstructionDiscovery.File[] } = { files: [] }
    const changes = yield* PubSub.sliding<string>(1)
    const watches = yield* FiberMap.make<string>()
    const watched = new Set<string>()

    const readStore = (store: Memory.Store) =>
      Memory.readStore(fs, store).pipe(
        Effect.map(({ entries, exists }) =>
          exists && entries.length > 0
            ? new InstructionDiscovery.File({ path: store.file, content: Memory.renderStore(entries) })
            : undefined,
        ),
        Effect.catch((error) =>
          Effect.logWarning("failed to load memory store", { path: store.file, error }).pipe(Effect.as(undefined)),
        ),
      )

    const publish = (update: Watcher.Update) => PubSub.publish(changes, update.path).pipe(Effect.asVoid)

    const ensureWatch = (target: string, type: "file" | "directory") =>
      Effect.gen(function* () {
        const canonical = path.resolve(target)
        const key = `${type}:${canonical}`
        if (watched.has(key)) return
        if (type === "file") {
          if (!(yield* fs.isDir(path.dirname(canonical)))) return
        } else if (!(yield* fs.isDir(canonical))) {
          return
        }
        watched.add(key)
        const updates = yield* watcher.subscribe(
          type === "directory"
            ? { path: canonical, type, ignore: FSUtil.ignoreGlobs }
            : { path: canonical, type },
        )
        yield* FiberMap.run(watches, key, updates.pipe(Stream.runForEach(publish)), {
          onlyIfMissing: true,
          startImmediately: true,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("failed to watch memory source", { path: canonical, type, cause }).pipe(Effect.asVoid),
          ),
        )
      })

    const refresh = Effect.fn("MemoryPlugin.refresh")(function* () {
      const memory = yield* Effect.forEach(stores, readStore)
      const cursor = yield* MemoryCompatibility.scanCursorRules(fs, roots).pipe(
        Effect.map((files) =>
          files.map((file) => new InstructionDiscovery.File({ path: file.path, content: file.content })),
        ),
        Effect.catch((error) =>
          Effect.logWarning("failed to load cursor rules", { error }).pipe(
            Effect.as([] as InstructionDiscovery.File[]),
          ),
        ),
      )
      loaded.files = [
        ...memory.filter((file): file is InstructionDiscovery.File => file !== undefined),
        ...cursor,
      ]
      for (const store of stores) yield* ensureWatch(store.file, "file")
      for (const root of [roots.projectDirectory, roots.home]) {
        yield* ensureWatch(path.join(root, ".cursorrules"), "file")
        yield* ensureWatch(path.join(root, ".cursor", "rules"), "directory")
      }
      for (const file of cursor) yield* ensureWatch(file.path, "file")
    })

    yield* refresh()
    yield* discovery.transform((editor) => {
      for (const file of loaded.files) editor.add(file)
    })

    const updates = yield* PubSub.subscribe(changes)
    yield* Stream.fromSubscription(updates).pipe(
      Stream.runForEach(() => refresh().pipe(Effect.andThen(discovery.reload()))),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})
