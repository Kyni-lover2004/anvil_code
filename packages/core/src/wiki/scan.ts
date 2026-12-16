import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import type { Environment } from "../environment/index.js"
import { IgnoreMatcher, isBuiltinIgnored } from "./ignore.js"
import { extractSymbols, languageOf, type Symbol } from "./symbols.js"

export class ScanError extends Schema.TaggedError<ScanError>()("Wiki.ScanError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export const DOC_EXTENSIONS: ReadonlySet<string> = new Set(["md", "mdx", "txt", "rst", "adoc"])

export const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "py", "pyi", "rb", "go", "rs",
  "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "fs", "php", "sh",
  "bash", "zsh", "fish", "sql", "html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "toml", "yaml", "yml", "lua", "ex", "exs", "erl", "hs", "scala", "dart", "zig", "nim", "proto",
  "graphql", "gql", "tf", "hcl", "cmake", "gradle",
])

export type FileKind = "doc" | "code"

export interface ScanLimits {
  readonly maxFiles: number
  readonly maxFileBytes: number
  readonly maxTotalBytes: number
  readonly maxDepth: number
  readonly maxEntries: number
  readonly maxGitignoreBytes: number
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = {
  maxFiles: 1_500,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 12 * 1024 * 1024,
  maxDepth: 14,
  maxEntries: 50_000,
  maxGitignoreBytes: 64 * 1024,
}

export interface ScannedFile {
  readonly path: string
  readonly kind: FileKind
  readonly text: string
  readonly size: number
  readonly hash: string
  readonly language?: string
  readonly symbols: readonly Symbol[]
}

export interface ScanSkipped {
  ignored: number
  symlinks: number
  binary: number
  tooLarge: number
  unsupported: number
  unreadable: number
}

export interface ScanResult {
  readonly files: readonly ScannedFile[]
  readonly skipped: ScanSkipped
  readonly truncated: boolean
  readonly root: string
}

const UTF8 = new TextDecoder("utf-8", { fatal: false })

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const validName = (name: string) => {
  if (!name || name === "." || name === "..") return false
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

export function fileKind(name: string): FileKind | undefined {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf(".")
  const ext = dot > 0 ? lower.slice(dot + 1) : ""
  if (DOC_EXTENSIONS.has(ext)) return "doc"
  if (CODE_EXTENSIONS.has(ext)) return "code"
  if (dot <= 0 && (lower === "readme" || lower === "changelog" || lower === "contributing" || lower === "license" || lower === "notice")) return "doc"
  if (name === "Makefile" || name === "Dockerfile" || name === "Justfile") return "code"
  return undefined
}

const containsNul = (bytes: Uint8Array) => {
  const limit = Math.min(bytes.length, 4096)
  for (let index = 0; index < limit; index++) if (bytes[index] === 0) return true
  return false
}

const hashOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/**
 * Scans a workspace through the environment's file API. Traversal is sorted, symlink-free, and bounded by
 * file count, file size, total bytes, depth, and entries. Nested .gitignore files are honored on top of the
 * built-in ignored directories.
 */
export function scanWorkspace(
  environment: Environment.Interface,
  root: string,
  overrides?: Partial<ScanLimits>,
): Effect.Effect<ScanResult, ScanError> {
  const limits: ScanLimits = { ...DEFAULT_SCAN_LIMITS, ...overrides }
  const files = environment.files
  const paths = environment.path
  const matcher = new IgnoreMatcher()
  const result: ScannedFile[] = []
  const skipped: ScanSkipped = {
    ignored: 0,
    symlinks: 0,
    binary: 0,
    tooLarge: 0,
    unsupported: 0,
    unreadable: 0,
  }
  let visited = 0
  let totalBytes = 0
  let truncated = false
  let stopped = false

  const readFile = Effect.fnUntraced(function* (absolute: string, relative: string, kind: FileKind) {
    if (result.length >= limits.maxFiles) {
      truncated = true
      stopped = true
      return
    }
    const info = yield* files.stat(absolute).pipe(
      Effect.catchTag("Environment.NotFound", () => Effect.succeed(undefined)),
      Effect.catchTag("Environment.Failed", () => {
        skipped.unreadable++
        return Effect.succeed(undefined)
      }),
    )
    if (!info) return
    if (info.type !== "file") {
      if (info.type === "symlink") skipped.symlinks++
      else skipped.unsupported++
      return
    }
    if (info.size > limits.maxFileBytes) {
      skipped.tooLarge++
      return
    }
    if (totalBytes + info.size > limits.maxTotalBytes) {
      truncated = true
      stopped = true
      return
    }
    const read = yield* files.read(absolute, { offset: 0, length: limits.maxFileBytes + 1 }).pipe(
      Effect.catchTag("Environment.NotFound", () => Effect.succeed(undefined)),
      Effect.catchTag("Environment.WrongKind", () => Effect.succeed(undefined)),
      Effect.catchTag("Environment.Failed", () => {
        skipped.unreadable++
        return Effect.succeed(undefined)
      }),
    )
    if (!read) return
    if (read.bytes.length > limits.maxFileBytes) {
      skipped.tooLarge++
      return
    }
    if (containsNul(read.bytes)) {
      skipped.binary++
      return
    }
    const text = UTF8.decode(read.bytes)
    totalBytes += read.bytes.length
    const language = kind === "code" ? languageOf(relative) : undefined
    result.push({
      path: relative,
      kind,
      text,
      size: read.bytes.length,
      hash: hashOf(read.bytes),
      ...(language ? { language } : {}),
      symbols: kind === "code" ? extractSymbols(relative, text) : [],
    })
  })

  const walk = (absoluteDir: string, relativeDir: string, depth: number): Effect.Effect<void, ScanError> =>
    Effect.gen(function* () {
      if (stopped) return
      if (depth > limits.maxDepth) {
        truncated = true
        return
      }
      const entries = yield* files.list(absoluteDir).pipe(
        Effect.mapError((error) => new ScanError({
          path: relativeDir || ".",
          message: depth === 0
            ? `Unable to read workspace directory: ${error._tag}`
            : `Unable to list ${relativeDir || "."}: ${error._tag}`,
        })),
        Effect.catchIf(
          () => depth > 0,
          () => Effect.succeed(undefined),
        ),
      )
      if (!entries) {
        skipped.unreadable++
        return
      }
      const sorted = [...entries].sort((a, b) => compare(a.name, b.name))
      const mark = matcher.mark()
      const gitignore = sorted.find((entry) => entry.name === ".gitignore" && entry.type === "file")
      if (gitignore) {
        const bytes = yield* files
          .read(paths.join(absoluteDir, ".gitignore"), { offset: 0, length: limits.maxGitignoreBytes })
          .pipe(
            Effect.map((value) => value.bytes),
            Effect.catch(() => Effect.succeed(undefined)),
          )
        if (bytes) matcher.add(relativeDir, UTF8.decode(bytes))
      }
      for (const entry of sorted) {
        if (stopped) break
        if (visited >= limits.maxEntries) {
          truncated = true
          stopped = true
          break
        }
        visited++
        if (!validName(entry.name)) {
          skipped.unsupported++
          continue
        }
        const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
        if (entry.type === "symlink" || entry.type === "other") {
          skipped.symlinks++
          continue
        }
        if (entry.type === "directory") {
          if (isBuiltinIgnored(entry.name, true) || matcher.ignores(relative, true)) {
            skipped.ignored++
            continue
          }
          yield* walk(paths.join(absoluteDir, entry.name), relative, depth + 1)
          continue
        }
        if (entry.type !== "file") {
          skipped.unsupported++
          continue
        }
        if (isBuiltinIgnored(entry.name, false) || matcher.ignores(relative, false)) {
          skipped.ignored++
          continue
        }
        const kind = fileKind(entry.name)
        if (!kind) {
          skipped.unsupported++
          continue
        }
        yield* readFile(paths.join(absoluteDir, entry.name), relative, kind)
      }
      matcher.restore(mark)
    })

  return walk(root, "", 0).pipe(
    Effect.map(() => ({ files: result, skipped, truncated, root })),
  )
}

