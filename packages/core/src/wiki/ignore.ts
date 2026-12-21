export const BUILTIN_IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  ".opencode",
  ".anvil",
  "node_modules",
  "bower_components",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "coverage",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
])

export const BUILTIN_IGNORED_FILES: ReadonlySet<string> = new Set([".DS_Store", "Thumbs.db"])

const MAX_RULES = 5_000
const MAX_PATTERN_LENGTH = 512

export interface IgnoreRule {
  readonly base: string
  readonly negated: boolean
  readonly directoryOnly: boolean
  readonly regex: RegExp
  readonly basename: boolean
}

export function isBuiltinIgnored(name: string, isDirectory: boolean) {
  if (isDirectory) return BUILTIN_IGNORED_DIRECTORIES.has(name)
  return BUILTIN_IGNORED_FILES.has(name)
}

/** Splits gitignore text into pattern lines, keeping escaped leading # and !. */
export function parseIgnoreLines(content: string): readonly string[] {
  const lines: string[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine
    let end = line.length
    while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
      if (end >= 2 && line[end - 2] === "\\") break
      end--
    }
    line = line.slice(0, end)
    if (!line) continue
    if (line.startsWith("#")) continue
    if (line.startsWith("\\#")) line = line.slice(1)
    else if (line.startsWith("\\!")) line = line.slice(1)
    if (line.length > MAX_PATTERN_LENGTH) line = line.slice(0, MAX_PATTERN_LENGTH)
    lines.push(line)
  }
  return lines
}

function globToRegexSource(glob: string): string {
  let source = ""
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!
    if (char === "*") {
      if (glob[index + 1] === "*") {
        while (glob[index + 1] === "*") index++
        if (glob[index + 1] === "/") {
          index++
          source += "(?:[^/]+/)*"
        } else source += ".*"
      } else source += "[^/]*"
    } else if (char === "?") source += "[^/]"
    else if (char === "[") {
      const close = glob.indexOf("]", index + 1)
      if (close === -1) source += "\\["
      else {
        let body = glob.slice(index + 1, close)
        if (body.startsWith("!")) body = "^" + body.slice(1)
        else if (body.startsWith("^")) body = "\\" + body
        source += "[" + body.replaceAll("\\", "\\\\").replaceAll("]", "\\]") + "]"
        index = close
      }
    } else if (char === "{") {
      const close = glob.indexOf("}", index + 1)
      if (close === -1) source += "\\{"
      else {
        const parts = glob.slice(index + 1, close).split(",")
        source += "(?:" + parts.map((part) => globToRegexSource(part)).join("|") + ")"
        index = close
      }
    } else {
      source += /[.+^$()|\\]/.test(char) ? "\\" + char : char
    }
  }
  return source
}

function compile(base: string, raw: string): IgnoreRule | undefined {
  let pattern = raw
  let negated = false
  if (pattern.startsWith("!")) {
    negated = true
    pattern = pattern.slice(1)
  }
  if (!pattern) return undefined
  let directoryOnly = false
  if (pattern.endsWith("/")) {
    directoryOnly = true
    pattern = pattern.slice(0, -1)
  }
  if (!pattern) return undefined
  let anchored = false
  if (pattern.startsWith("/")) {
    anchored = true
    pattern = pattern.slice(1)
  }
  if (!pattern) return undefined
  const hasSlash = pattern.includes("/")
  const basename = !anchored && !hasSlash
  const source = globToRegexSource(pattern)
  try {
    const regex = basename ? new RegExp(`(?:^|/)${source}$`) : new RegExp(`^${source}$`)
    return { base, negated, directoryOnly, regex, basename }
  } catch {
    return undefined
  }
}

/**
 * Gitignore-style matcher. Rules are evaluated in insertion order and the last matching rule wins.
 * A directory matched by an ignore rule excludes everything beneath it, matching git's behavior.
 */
export class IgnoreMatcher {
  private readonly rules: IgnoreRule[] = []

  add(base: string, content: string): void {
    const normalizedBase = base.replace(/^\/+|\/+$/g, "")
    for (const line of parseIgnoreLines(content)) {
      if (this.rules.length >= MAX_RULES) return
      const rule = compile(normalizedBase, line)
      if (rule) this.rules.push(rule)
    }
  }

  addPattern(base: string, pattern: string): void {
    if (this.rules.length >= MAX_RULES) return
    const rule = compile(base.replace(/^\/+|\/+$/g, ""), pattern)
    if (rule) this.rules.push(rule)
  }

  get size() {
    return this.rules.length
  }

  mark(): number {
    return this.rules.length
  }

  restore(mark: number): void {
    if (mark < this.rules.length) this.rules.length = Math.max(0, mark)
  }

  private matchOne(path: string, isDirectory: boolean): boolean | undefined {
    let result: boolean | undefined
    for (const rule of this.rules) {
      if (rule.directoryOnly && !isDirectory) continue
      let rel: string
      if (rule.base === "") rel = path
      else if (path === rule.base) rel = ""
      else if (path.startsWith(rule.base + "/")) rel = path.slice(rule.base.length + 1)
      else continue
      if (rel === "") continue
      if (!rule.regex.test(rel)) continue
      result = !rule.negated
    }
    return result
  }

  /** True when the path is ignored, including when an ancestor directory is ignored. */
  ignores(path: string, isDirectory: boolean): boolean {
    const segments = path.split("/").filter(Boolean)
    for (let index = 1; index < segments.length; index++) {
      const ancestor = segments.slice(0, index).join("/")
      if (this.matchOne(ancestor, true) === true) return true
    }
    return this.matchOne(segments.join("/"), isDirectory) === true
  }
}
