export * as MemoryCompatibility from "./compatibility.js"

import path from "path"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import * as Memory from "../memory.js"

export interface InstructionFile {
  readonly path: string
  readonly content: string
}

export interface ImportResult {
  readonly files: ReadonlyArray<string>
  readonly total: number
  readonly imported: number
  readonly deduped: number
  readonly rotated: number
}

const boundedContent = (fs: FSUtil.Interface, file: string) =>
  Effect.gen(function* () {
    const content = yield* fs.readFileStringSafe(file)
    if (content === undefined) return undefined
    const bytes = Buffer.byteLength(content, "utf8")
    if (bytes > Memory.Limits.maxCompatibilityFileBytes) {
      yield* Effect.logWarning("compatibility instruction file exceeds size limit", {
        file,
        bytes,
        limit: Memory.Limits.maxCompatibilityFileBytes,
      })
      return undefined
    }
    return content.trim().length === 0 ? undefined : content
  })

const cursorRuleFiles = Effect.fn("MemoryCompatibility.cursorRuleFiles")(function* (
  fs: FSUtil.Interface,
  root: string,
  seen: Set<string>,
) {
  const files: InstructionFile[] = []
  const add = (file: string, content: string | undefined) => {
    if (content === undefined) return
    const resolved = path.resolve(file)
    if (seen.has(resolved)) return
    seen.add(resolved)
    files.push({ path: resolved, content })
  }
  add(path.join(root, ".cursorrules"), yield* boundedContent(fs, path.join(root, ".cursorrules")))
  const directory = path.join(root, ".cursor", "rules")
  if (!(yield* fs.isDir(directory))) return files
  const matches = yield* fs.scan("**/*", {
    cwd: directory,
    absolute: true,
    include: "file",
    dot: true,
    ignore: FSUtil.ignoreGlobs,
  })
  const rules = matches
    .filter((file) => /\.(md|mdc)$/i.test(file))
    .map((file) => path.resolve(file))
    .toSorted((a, b) => a.localeCompare(b))
  for (const file of rules) add(file, yield* boundedContent(fs, file))
  return files
})

/** Reads only Cursor instruction compatibility files; AGENTS.md and CLAUDE.md are already discovered elsewhere. */
export const scanCursorRules = Effect.fn("MemoryCompatibility.scanCursorRules")(function* (
  fs: FSUtil.Interface,
  roots: Pick<Memory.Roots, "projectDirectory" | "home">,
) {
  const seen = new Set<string>()
  const files: InstructionFile[] = []
  const total = { bytes: 0 }
  for (const root of [roots.projectDirectory, roots.home]) {
    if (!root) continue
    const found = yield* cursorRuleFiles(fs, root, seen)
    for (const file of found) {
      const bytes = Buffer.byteLength(file.content, "utf8")
      if (total.bytes + bytes > Memory.Limits.maxCompatibilityTotalBytes) {
        yield* Effect.logWarning("cursor rules exceed total instruction size limit", {
          file: file.path,
          limit: Memory.Limits.maxCompatibilityTotalBytes,
        })
        continue
      }
      total.bytes += bytes
      files.push(file)
    }
  }
  return files
})

/** Reads AGENTS.md, CLAUDE.md, existing instruction files, and Cursor rules from project, user config, and home. */
export const readCompatibilityFiles = Effect.fn("MemoryCompatibility.readCompatibilityFiles")(function* (
  fs: FSUtil.Interface,
  roots: Memory.Roots,
) {
  const seen = new Set<string>()
  const files: InstructionFile[] = []
  const add = (file: string, content: string | undefined) => {
    if (content === undefined) return
    const resolved = path.resolve(file)
    if (seen.has(resolved)) return
    seen.add(resolved)
    files.push({ path: resolved, content })
  }
  const candidates = [
    path.join(roots.projectDirectory, "AGENTS.md"),
    path.join(roots.projectDirectory, "CLAUDE.md"),
    path.join(roots.projectDirectory, ".github", "copilot-instructions.md"),
    path.join(roots.configDirectory, "AGENTS.md"),
    path.join(roots.configDirectory, "CLAUDE.md"),
    path.join(roots.home, ".claude", "CLAUDE.md"),
  ]
  for (const file of candidates) add(file, yield* boundedContent(fs, file))
  const cursor = yield* scanCursorRules(fs, roots)
  for (const file of cursor) add(file.path, file.content)
  return files
})

/** Extracts concise rules from instruction Markdown: list items and paragraphs, outside frontmatter and code fences. */
export function extractEntries(files: ReadonlyArray<InstructionFile>): ReadonlyArray<string> {
  const seen = new Set<string>()
  const entries: string[] = []
  const add = (text: string) => {
    const validated = Memory.validateEntry(text)
    if (!validated.ok) return
    const key = Memory.entryKey(validated.value)
    if (seen.has(key)) return
    seen.add(key)
    entries.push(validated.value)
  }
  for (const file of files) {
    const lines = file.content.replace(/\r\n?/g, "\n").split("\n")
    let start = 0
    if (lines[0]?.trim() === "---") {
      const close = lines.findIndex((line, index) => index > 0 && (line.trim() === "---" || line.trim() === "..."))
      if (close > 0) start = close + 1
    }
    let inFence = false
    let paragraph: string[] = []
    const flush = () => {
      if (paragraph.length > 0) add(paragraph.join(" "))
      paragraph = []
    }
    for (let index = start; index < lines.length; index++) {
      const raw = lines[index] ?? ""
      const line = raw.trim()
      if (/^(\x60\x60\x60|~~~)/.test(line)) {
        inFence = !inFence
        flush()
        continue
      }
      if (inFence) continue
      if (!line) {
        flush()
        continue
      }
      if (/^#{1,6}\s/.test(line) || line.startsWith("<!--") || line.startsWith("<") || line.startsWith("|")) {
        flush()
        continue
      }
      const listItem = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line)
      if (listItem) {
        flush()
        const item = listItem[1] ?? ""
        if (item.trim()) add(item)
        continue
      }
      if (/^\s{2,}\S/.test(raw)) continue
      paragraph.push(line)
    }
    flush()
  }
  return entries
}

/** Imports rules from existing instruction files into a memory store, deduplicating and rotating within limits. */
export const importCompatibility = Effect.fn("MemoryCompatibility.import")(function* (
  fs: FSUtil.Interface,
  store: Memory.Store,
  roots: Memory.Roots,
) {
  const files = yield* readCompatibilityFiles(fs, roots)
  const entries = extractEntries(files)
  let imported = 0
  let deduped = 0
  let rotated = 0
  for (const entry of entries) {
    const result = yield* Memory.addEntry(fs, store, entry)
    if (result.status === "added") imported++
    else deduped++
    rotated += result.rotated
  }
  return {
    files: files.map((file) => file.path),
    total: entries.length,
    imported,
    deduped,
    rotated,
  } satisfies ImportResult
})

export type ExportFormat = "agents" | "claude" | "cursor"

/** Renders memory entries as a portable instruction file for AGENTS.md, CLAUDE.md, or a Cursor always-on rule. */
export function exportMemory(entries: ReadonlyArray<string>, format: ExportFormat) {
  const bullets = entries.map((entry) => `- ${Memory.normalizeEntry(entry)}`).join("\n")
  if (format === "cursor") {
    return [
      "---",
      "description: Project memory",
      "alwaysApply: true",
      "---",
      "",
      "# Project memory",
      ...(bullets ? ["", bullets] : []),
      "",
    ].join("\n")
  }
  const heading = format === "claude" ? "# Claude memory" : "# Project memory"
  return [heading, ...(bullets ? ["", bullets] : []), ""].join("\n")
}

export const exportToFile = Effect.fn("MemoryCompatibility.exportToFile")(function* (
  fs: FSUtil.Interface,
  target: string,
  entries: ReadonlyArray<string>,
  format: ExportFormat,
) {
  const content = exportMemory(entries, format)
  yield* Memory.writeAtomicText(fs, target, content)
  return { path: target, content }
})
