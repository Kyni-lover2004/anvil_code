export * as GrepTool from "./grep.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import path from "path"
import { Config } from "../../config.js"
import { FileSystem } from "../../filesystem.js"
import { Location } from "../../location.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { Ripgrep } from "../../ripgrep.js"
import { ToolOutput } from "../../tool-output.js"
import { RelativePath } from "../../schema.js"
import { ToolSearch } from "../search.js"

export const name = "grep"

export const Input = Schema.Struct({
  pattern: FileSystem.GrepInput.fields.pattern
    .check(Schema.isMinLength(1, { message: "Pattern must not be empty" }))
    .annotate({
      description: "Regular expression or literal text to match in file contents.",
    }),
  path: Schema.optionalKey(RelativePath).annotate({
    description: "File or directory to search. Defaults to the current working directory.",
  }),
  include: FileSystem.GrepInput.fields.include.annotate({
    description: 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")',
  }),
  literal: FileSystem.GrepInput.fields.literal.annotate({
    description: "Treat `pattern` as exact text instead of a regular expression (default: false).",
  }),
  caseSensitive: FileSystem.GrepInput.fields.caseSensitive.annotate({
    description: "Use case-sensitive matching (default: true).",
  }),
  limit: FileSystem.GrepInput.fields.limit.annotate({
    description: `Maximum number of matching lines to return (default: ${FileSystem.DEFAULT_SEARCH_LIMIT})`,
  }),
  outputMode: Schema.optionalKey(Schema.Literals(["content", "files_only", "count"])).annotate({
    description: "Show matching lines (default), matching file paths, or match counts per file.",
  }),
  beforeContext: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(20))),
  afterContext: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(20))),
  context: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(20))),
})

export const Output = Schema.Array(FileSystem.Match)
type EncodedOutput = typeof Output.Encoded

// A line longer than the limit is previewed as a window around its first match, which can hide the others.
const note = (match: EncodedOutput[number]) => {
  const count = match.submatches.length
  if (count < 2 || match.text.length <= Ripgrep.MAX_LINE_CHARS) return ""
  return ` (${count < Ripgrep.MAX_SUBMATCHES ? count : `${count}+`} matches, showing the first)`
}

const notice = (shown: number) =>
  `(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`

type MatchContext = {
  readonly before: readonly string[]
  readonly after: readonly string[]
}

// Shows whole matches up to the tool output byte limit, leaving room for the truncation notice.
const render = (
  matches: EncodedOutput,
  truncated: boolean,
  maxBytes = ToolOutput.MAX_BYTES,
  mode: "content" | "files_only" | "count" = "content",
  contexts: ReadonlyMap<string, MatchContext> = new Map(),
) => {
  if (mode !== "content") {
    const counts = new Map<string, number>()
    for (const match of matches) counts.set(match.entry.path, (counts.get(match.entry.path) ?? 0) + 1)
    const lines: string[] = []
    let bytes = 0
    for (const [file, count] of counts) {
      const line = mode === "count" ? `${file}: ${count}` : file
      const size = Buffer.byteLength(line) + 1
      if (bytes + size > maxBytes - Buffer.byteLength(notice(counts.size)) - 2) break
      lines.push(line)
      bytes += size
    }
    const cut = truncated || lines.length < counts.size
    if (cut) lines.push(notice(lines.length))
    return { content: lines.join("\n") || "No matches found", truncated: cut }
  }
  const lines = matches.length === 0 ? ["No matches found"] : [`Found ${matches.length} matches`]
  const budget = maxBytes - Buffer.byteLength(`\n\n${notice(matches.length)}`)
  let bytes = Buffer.byteLength(lines[0]!)
  let current = ""
  let shown = 0
  for (const match of matches) {
    const next = current === match.entry.path ? [] : [...(current ? [""] : []), `${match.entry.path}:`]
    const ctx = contexts.get(`${match.entry.path}:${match.line}`)
    if (ctx?.before.length) next.push(...ctx.before)
    next.push(`  Line ${match.line}${note(match)}: ${match.text}`)
    if (ctx?.after.length) next.push(...ctx.after)
    const size = next.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
    if (bytes + size > budget) break
    bytes += size
    lines.push(...next)
    current = match.entry.path
    shown++
  }
  const cut = truncated || shown < matches.length
  if (cut) lines.push("", notice(shown))
  return { content: lines.join("\n"), truncated: cut }
}

/** Format raw search matches into concise model content. */
export const toModelContent = (matches: EncodedOutput, truncated = false) => render(matches, truncated).content

/** Grep leaf that defaults its filesystem root to the active Location. */
export const Plugin = {
  id: "opencode.tool.grep",
  effect: Effect.fn("GrepTool.Plugin")(function* (ctx: Context) {
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description:
            "Search file contents with ripgrep. Returns matching lines with optional surrounding context, file paths only, or counts per file. Narrow searches with `path` or `include`.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const target = yield* access.resolve({ path: input.path ?? "." })
              yield* ToolSearch.available(target.environment)
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: name,
                resources: [input.pattern],
                save: ["*"],
                metadata: {
                  root: ".",
                  path: input.path,
                  include: input.include,
                  literal: input.literal,
                  caseSensitive: input.caseSensitive,
                  limit: input.limit,
                  outputMode: input.outputMode,
                  beforeContext: input.beforeContext,
                  afterContext: input.afterContext,
                  context: input.context,
                },
                ...Permission.invocation(context),
              })
              const root = target.absolute
              const type = yield* ToolSearch.pathType(target.environment.files, root, input.path ?? ".")
              const cwd = type === "directory" ? root : path.dirname(root)
              const result = yield* ToolSearch.bounded(input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT, (limit) =>
                ripgrep.grep({
                  environment: target.environment,
                  cwd,
                  pattern: input.pattern,
                  file: type === "file" ? path.basename(root) : undefined,
                  include: input.include,
                  literal: input.literal,
                  caseSensitive: input.caseSensitive,
                  limit,
                }),
              )
              const before = input.beforeContext ?? input.context ?? 0
              const after = input.afterContext ?? input.context ?? 0
              const contexts = new Map<string, MatchContext>()
              if ((before > 0 || after > 0) && (input.outputMode ?? "content") === "content") {
                const files = new Map<string, number[]>()
                for (const item of result.items) {
                  const lines = files.get(item.entry.path) ?? []
                  lines.push(item.line)
                  files.set(item.entry.path, lines)
                }
                for (const [file, lines] of files) {
                  const absolute = path.resolve(cwd, file)
                  const readable = yield* permission.allows({
                    action: "read",
                    resources: [absolute],
                    save: ["*"],
                    ...Permission.invocation(context),
                  })
                  if (!readable) continue
                  const probe = yield* target.environment.files.read(absolute, { offset: 0, length: 0 })
                  // Context is bounded to files small enough to inspect without unbounded memory usage.
                  if (probe.info.size > 1024 * 1024) continue
                  const data = yield* target.environment.files.read(absolute)
                  const text = new TextDecoder().decode(data.bytes).split(/\r?\n/)
                  const formatLine = (number: number) =>
                    `    ${number}: ${text[number - 1]?.slice(0, Ripgrep.MAX_LINE_CHARS) ?? ""}`
                  for (const line of lines) {
                    const start = Math.max(1, line - before)
                    const end = Math.min(text.length, line + after)
                    contexts.set(`${absolute}:${line}`, {
                      before: Array.from({ length: line - start }, (_, i) => formatLine(start + i)),
                      after: Array.from({ length: end - line }, (_, i) => formatLine(line + i + 1)),
                    })
                  }
                }
              }
              return {
                matches: result.items.map((match) =>
                  FileSystem.Match.make({
                    ...match,
                    entry: FileSystem.Entry.make({
                      ...match.entry,
                      path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, match.entry.path))),
                    }),
                  }),
                ),
                truncated: result.truncated,
                maxBytes: Config.latest(yield* config.entries(), "tool_output")?.max_bytes,
                contexts,
              }
            }).pipe(
              Effect.map((result) => {
                const rendered = render(
                  result.matches.map((match) => ({
                    ...match,
                    entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) },
                  })),
                  result.truncated,
                  result.maxBytes,
                  input.outputMode,
                  result.contexts,
                )
                return {
                  output: result.matches,
                  content: rendered.content,
                  metadata: { matches: result.matches.length, truncated: rendered.truncated },
                }
              }),
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                if (error instanceof Ripgrep.InvalidGlobError)
                  return new ToolFailure({ message: `Invalid glob in include ${error.message}` })
                if (error instanceof Ripgrep.InvalidPatternError)
                  return new ToolFailure({ message: `Invalid regex pattern: ${error.message}` })
                return new ToolFailure({ message: `Unable to grep for ${input.pattern}`, error })
              }),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
