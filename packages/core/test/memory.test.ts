import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import * as Memory from "@opencode/core/memory"
import { MemoryCompatibility } from "@opencode/core/memory/compatibility"
import { FSUtil } from "@opencode/util/fs-util"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(FSUtil.node))

const roots = (base: string): Memory.Roots => ({
  projectDirectory: path.join(base, "project"),
  configDirectory: path.join(base, "config"),
  home: path.join(base, "home"),
})

const write = (file: string, content: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
  })

describe("Memory store", () => {
  test("validates rules and normalizes whitespace", () => {
    expect(Memory.validateEntry("  keep   tests\n fast  ")).toEqual({
      ok: true,
      value: "keep tests fast",
    })
    expect(Memory.validateEntry("   ")).toEqual({ ok: false, message: "Memory entry is empty" })
    expect(Memory.validateEntry("bad\u0007entry")).toEqual({
      ok: false,
      message: "Memory entry contains control characters",
    })
    const oversized = "x".repeat(Memory.Limits.maxEntryBytes + 1)
    expect(Memory.validateEntry(oversized)).toEqual({
      ok: false,
      message: `Memory entry is ${Memory.Limits.maxEntryBytes + 1} bytes; the limit is ${Memory.Limits.maxEntryBytes} bytes`,
    })
  })

  it.effect("writes atomically, deduplicates normalized entries, and moves repeats to newest", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsutil = yield* FSUtil.Service
      const store = Memory.storeFor("project", roots(tmp.path))

      const first = yield* Memory.addEntry(fsutil, store, "Use bun test")
      expect(first).toMatchObject({ status: "added", entries: 1 })
      const second = yield* Memory.addEntry(fsutil, store, "  use   BUN test ")
      expect(second).toMatchObject({ status: "deduped", entries: 1 })
      yield* Memory.addEntry(fsutil, store, "Keep diffs minimal")
      yield* Memory.addEntry(fsutil, store, "use bun test")
      const stored = yield* Memory.readStore(fsutil, store)
      expect(stored.entries).toEqual(["Keep diffs minimal", "use bun test"])
      expect(yield* fsutil.readFileStringSafe(store.file)).toBe(
        "# Memory\n\n- Keep diffs minimal\n- use bun test\n",
      )
      const names = yield* fsutil.readDirectory(store.directory)
      expect(names.some((name) => name.includes(".tmp"))).toBe(false)
    }),
  )

  it.effect("rotates at the entry limit, archives the oldest entry, and prunes old archives", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsutil = yield* FSUtil.Service
      const store = Memory.storeFor("project", roots(tmp.path))
      const entries = Array.from({ length: Memory.Limits.maxEntries }, (_, index) => `rule-${String(index).padStart(3, "0")}`)
      yield* fsutil.writeWithDirs(store.file, Memory.renderStore(entries))
      yield* fsutil.ensureDir(store.archiveDirectory)
      for (let index = 0; index < 6; index++) {
        yield* fsutil.writeWithDirs(
          path.join(store.archiveDirectory, `MEMORY-${String(index).padStart(13, "0")}-old.md`),
          "old archive",
        )
      }

      const added = yield* Memory.addEntry(fsutil, store, "newest rule")
      expect(added).toMatchObject({ status: "added", entries: Memory.Limits.maxEntries, rotated: 1 })
      expect(added.archivePath).toBeDefined()
      const stored = yield* Memory.readStore(fsutil, store)
      expect(stored.entries[0]).toBe("rule-001")
      expect(stored.entries.at(-1)).toBe("newest rule")
      expect(stored.entries).not.toContain("rule-000")
      const archived = yield* fsutil.readFileStringSafe(added.archivePath!)
      expect(archived).toContain("- rule-000")
      const archives = (yield* fsutil.readDirectory(store.archiveDirectory))
        .filter((name) => name.endsWith(".md"))
        .toSorted()
      expect(archives).toHaveLength(Memory.Limits.maxArchives)
      expect(archives).toContain(path.basename(added.archivePath!))
      expect(archives).not.toContain("MEMORY-0000000000000-old.md")
    }),
  )

  it.effect("rotates to stay under the byte limit", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsutil = yield* FSUtil.Service
      const store = Memory.storeFor("user", roots(tmp.path))
      let last: Memory.AddResult | undefined
      for (let index = 0; index < 30; index++) {
        last = yield* Memory.addEntry(fsutil, store, `entry-${index}-${"x".repeat(900)}`)
      }
      const stored = yield* Memory.readStore(fsutil, store)
      expect(Buffer.byteLength(Memory.renderStore(stored.entries), "utf8")).toBeLessThanOrEqual(
        Memory.Limits.maxStoreBytes,
      )
      expect(stored.entries.length).toBeLessThan(Memory.Limits.maxEntries)
      expect(stored.entries.at(-1)).toContain("entry-29-")
      expect(last?.rotated).toBeGreaterThan(0)
    }),
  )

  it.effect("fails closed on corrupt store content without overwriting it", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsutil = yield* FSUtil.Service
      const store = Memory.storeFor("project", roots(tmp.path))
      yield* fsutil.writeWithDirs(store.file, "not a memory file\n")
      const readError = yield* Memory.readStore(fsutil, store).pipe(Effect.flip)
      expect(readError).toBeInstanceOf(Memory.CorruptError)
      const addError = yield* Memory.addEntry(fsutil, store, "new rule").pipe(Effect.flip)
      expect(addError).toBeInstanceOf(Memory.CorruptError)
      expect(yield* fsutil.readFileStringSafe(store.file)).toBe("not a memory file\n")
    }),
  )

  it.effect("validates and writes skills atomically with frontmatter and idempotent unchanged status", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsutil = yield* FSUtil.Service
      const inputRoots = roots(tmp.path)
      expect(Memory.validateSkill({ name: "Bad Name", description: "x", content: "body" }).ok).toBe(false)
      expect(Memory.validateSkill({ name: "ok", description: "x", content: "" }).ok).toBe(false)

      const skill = { name: "test-fix", description: "Fix flaky tests", content: "1. Reproduce\n2. Fix" }
      const first = yield* Memory.writeSkill(fsutil, { scope: "project", roots: inputRoots, skill })
      expect(first).toMatchObject({ overwritten: false, changed: true })
      expect(first.path).toBe(path.join(inputRoots.projectDirectory, ".opencode", "skills", "test-fix", "SKILL.md"))
      expect(first.content).toContain('name: "test-fix"')
      expect(first.content).toContain("1. Reproduce")
      const second = yield* Memory.writeSkill(fsutil, { scope: "project", roots: inputRoots, skill })
      expect(second).toMatchObject({ overwritten: true, changed: false })
      const updated = yield* Memory.writeSkill(fsutil, {
        scope: "project",
        roots: inputRoots,
        skill: { ...skill, content: "updated" },
      })
      expect(updated).toMatchObject({ overwritten: true, changed: true })
      expect(yield* fsutil.readFileStringSafe(updated.path)).toBe(updated.content)
    }),
  )
})

describe("Memory compatibility", () => {
  it.effect("reads AGENTS, CLAUDE, Cursor rules, and imports/exports bounded entries", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsutil = yield* FSUtil.Service
      const inputRoots = roots(tmp.path)
      const project = inputRoots.projectDirectory
      yield* write(
        path.join(project, "AGENTS.md"),
        [
          "# Project rules",
          "",
          "- Use bun test",
          "- Use bun test",
          "",
          "Never edit generated files.",
          "",
          "```md",
          "- do not import code block bullets",
          "```",
        ].join("\n"),
      )
      yield* write(path.join(project, "CLAUDE.md"), "Prefer small commits.\n")
      yield* write(path.join(project, ".github", "copilot-instructions.md"), "- Copilot rule\n")
      yield* write(path.join(project, ".cursorrules"), "- Cursor legacy\n")
      yield* write(
        path.join(project, ".cursor", "rules", "style.mdc"),
        ["---", "description: Style", "alwaysApply: true", "---", "# Style", "- Prefer tabs", ""].join("\n"),
      )
      yield* write(path.join(project, ".cursor", "rules", "ignored.txt"), "- Not markdown\n")
      yield* write(path.join(inputRoots.home, ".cursor", "rules", "global.mdc"), "- Global cursor rule\n")
      yield* write(path.join(inputRoots.configDirectory, "AGENTS.md"), "- Global agent rule\n")

      const files = yield* MemoryCompatibility.readCompatibilityFiles(fsutil, inputRoots)
      const paths = files.map((file) => file.path)
      expect(paths).toContain(path.join(project, "AGENTS.md"))
      expect(paths).toContain(path.join(project, "CLAUDE.md"))
      expect(paths).toContain(path.join(project, ".github", "copilot-instructions.md"))
      expect(paths).toContain(path.join(project, ".cursorrules"))
      expect(paths).toContain(path.join(project, ".cursor", "rules", "style.mdc"))
      expect(paths).toContain(path.join(inputRoots.home, ".cursor", "rules", "global.mdc"))
      expect(paths).toContain(path.join(inputRoots.configDirectory, "AGENTS.md"))
      expect(paths.some((file) => file.endsWith("ignored.txt"))).toBe(false)

      const entries = MemoryCompatibility.extractEntries(files)
      expect(entries).toContain("Use bun test")
      expect(entries.filter((entry) => entry.toLowerCase() === "use bun test")).toHaveLength(1)
      expect(entries).toContain("Never edit generated files.")
      expect(entries).toContain("Prefer small commits.")
      expect(entries).toContain("Copilot rule")
      expect(entries).toContain("Cursor legacy")
      expect(entries).toContain("Prefer tabs")
      expect(entries).toContain("Global cursor rule")
      expect(entries).toContain("Global agent rule")
      expect(entries).not.toContain("do not import code block bullets")
      expect(entries.some((entry) => entry.startsWith("description:"))).toBe(false)

      const store = Memory.storeFor("project", inputRoots)
      const imported = yield* MemoryCompatibility.importCompatibility(fsutil, store, inputRoots)
      expect(imported.imported).toBe(entries.length)
      expect(imported.deduped).toBe(0)
      const again = yield* MemoryCompatibility.importCompatibility(fsutil, store, inputRoots)
      expect(again.imported).toBe(0)
      expect(again.deduped).toBe(entries.length)
      expect((yield* Memory.readStore(fsutil, store)).entries).toEqual(entries)

      const cursor = MemoryCompatibility.exportMemory(entries, "cursor")
      expect(cursor).toContain("alwaysApply: true")
      expect(cursor).toContain("- Use bun test")
      expect(MemoryCompatibility.exportMemory(entries, "claude")).toContain("# Claude memory")
      const exported = yield* MemoryCompatibility.exportToFile(
        fsutil,
        path.join(project, "MEMORY_EXPORT.md"),
        entries,
        "agents",
      )
      expect(yield* fsutil.readFileStringSafe(exported.path)).toContain("- Prefer tabs")
    }),
  )

  it.effect("skips compatibility files over the per-file byte limit", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsutil = yield* FSUtil.Service
      const inputRoots = roots(tmp.path)
      yield* write(
        path.join(inputRoots.projectDirectory, "CLAUDE.md"),
        "x".repeat(Memory.Limits.maxCompatibilityFileBytes + 1),
      )
      yield* write(path.join(inputRoots.projectDirectory, "AGENTS.md"), "- Kept\n")
      const files = yield* MemoryCompatibility.readCompatibilityFiles(fsutil, inputRoots)
      expect(files.map((file) => path.basename(file.path))).toEqual(["AGENTS.md"])
    }),
  )
})
