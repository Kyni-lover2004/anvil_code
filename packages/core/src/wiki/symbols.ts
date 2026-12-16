import { Schema } from "effect"

export const KINDS = [
  "function",
  "method",
  "class",
  "interface",
  "type",
  "enum",
  "struct",
  "trait",
  "variable",
  "module",
] as const

export const Kind = Schema.Literals(KINDS)
export type Kind = typeof Kind.Type

export interface Symbol {
  readonly name: string
  readonly kind: Kind
  readonly line: number
  readonly signature: string
}

export const MAX_SYMBOLS_PER_FILE = 200
const MAX_LINE_LENGTH = 240
const MAX_LINES = 20_000

const EXTENSIONS: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "typescript",
  jsx: "typescript",
  mjs: "typescript",
  cjs: "typescript",
  py: "python",
  pyi: "python",
  go: "go",
  rs: "rust",
  java: "jvm",
  kt: "jvm",
  kts: "jvm",
  cs: "jvm",
  swift: "swift",
  c: "c",
  h: "c",
  cc: "c",
  cpp: "c",
  cxx: "c",
  hpp: "c",
  hh: "c",
  rb: "ruby",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  php: "php",
  lua: "lua",
  ex: "elixir",
  exs: "elixir",
  scala: "jvm",
  dart: "jvm",
}

export function languageOf(path: string): string | undefined {
  const base = path.slice(path.lastIndexOf("/") + 1)
  if (base === "Makefile" || base === "Dockerfile") return "shell"
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return undefined
  return EXTENSIONS[base.slice(dot + 1).toLowerCase()]
}

const trimmed = (line: string) => line.trim()
const isComment = (line: string) => /^(?:\/\/|\/\*|\*|#(?!\[)|--|;)/.test(line)

const push = (out: Symbol[], name: string, kind: Kind, line: number, signature: string) => {
  if (out.length >= MAX_SYMBOLS_PER_FILE) return
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return
  out.push({
    name,
    kind,
    line,
    signature: signature.length > MAX_LINE_LENGTH ? signature.slice(0, MAX_LINE_LENGTH).trimEnd() : signature,
  })
}

const braceDelta = (line: string) => {
  let delta = 0
  for (const char of line) {
    if (char === "{") delta++
    if (char === "}") delta--
  }
  return delta
}

function extractTypescript(lines: readonly string[], out: Symbol[]) {
  let depth = 0
  let classes: number[] = []
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!
    const line = trimmed(raw)
    if (!line || isComment(line)) {
      depth += braceDelta(raw)
      continue
    }
    const indent = raw.length - raw.trimStart().length
    let rest = line
    let stripped = true
    while (stripped) {
      stripped = false
      const next = rest.replace(
        /^(?:export|default|declare|abstract|async|public|private|protected|static|readonly|override)\s+/,
        "",
      )
      if (next !== rest) {
        rest = next
        stripped = true
      }
    }
    if (classes.length > 0 && depth < classes[classes.length - 1]!) classes = []
    let match: RegExpMatchArray | null
    if ((match = rest.match(/^function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[(<]/)))
      push(out, match[1]!, "function", index + 1, line)
    else if ((match = rest.match(/^class\s+([A-Za-z_$][\w$]*)/))) {
      push(out, match[1]!, "class", index + 1, line)
      const bodyDepth = depth + braceDelta(raw)
      if (line.includes("{")) classes.push(bodyDepth > depth ? bodyDepth : depth + 1)
    } else if ((match = rest.match(/^interface\s+([A-Za-z_$][\w$]*)/)))
      push(out, match[1]!, "interface", index + 1, line)
    else if ((match = rest.match(/^type\s+([A-Za-z_$][\w$]*)\b[^=]*=/)))
      push(out, match[1]!, "type", index + 1, line)
    else if ((match = rest.match(/^enum\s+([A-Za-z_$][\w$]*)/))) push(out, match[1]!, "enum", index + 1, line)
    else if ((match = rest.match(/^(?:namespace|module)\s+([A-Za-z_$][\w$]*)/)))
      push(out, match[1]!, "module", index + 1, line)
    else if ((match = rest.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/)))
      push(out, match[1]!, "function", index + 1, line)
    else if ((match = rest.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/)))
      push(out, match[1]!, "variable", index + 1, line)
    else if (
      classes.length > 0 &&
      indent > 0 &&
      (match = rest.match(
        /^(?:(?:get|set)\s+)?(?:#?[A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{=]+)?\{?\s*$/,
      )) &&
      !/^(?:if|for|while|switch|catch|return|function|class|constructor\s*\()\b/.test(rest)
    )
      push(out, rest.match(/^(?:(?:get|set)\s+)?(#?[A-Za-z_$][\w$]*)/)![1]!, "method", index + 1, line)
    depth += braceDelta(raw)
  }
}

function extractPython(lines: readonly string[], out: Symbol[]) {
  let classIndent: number | undefined
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!
    const line = trimmed(raw)
    if (!line || line.startsWith("#")) continue
    const indent = raw.length - raw.trimStart().length
    if (classIndent !== undefined && indent <= classIndent) classIndent = undefined
    let match: RegExpMatchArray | null
    if ((match = line.match(/^class\s+([A-Za-z_]\w*)/))) {
      push(out, match[1]!, "class", index + 1, line)
      classIndent = indent
    } else if ((match = line.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/))) {
      push(out, match[1]!, classIndent !== undefined ? "method" : "function", index + 1, line)
    }
  }
}

function extractGo(lines: readonly string[], out: Symbol[]) {
  for (let index = 0; index < lines.length; index++) {
    const line = trimmed(lines[index]!)
    let match: RegExpMatchArray | null
    if ((match = line.match(/^func\s+\([^)]*\)\s*([A-Za-z_]\w*)\s*\(/)))
      push(out, match[1]!, "method", index + 1, line)
    else if ((match = line.match(/^func\s+([A-Za-z_]\w*)\s*[(<]/))) push(out, match[1]!, "function", index + 1, line)
    else if ((match = line.match(/^type\s+([A-Za-z_]\w*)\s+struct\b/))) push(out, match[1]!, "struct", index + 1, line)
    else if ((match = line.match(/^type\s+([A-Za-z_]\w*)\s+interface\b/)))
      push(out, match[1]!, "interface", index + 1, line)
    else if ((match = line.match(/^type\s+([A-Za-z_]\w*)\b/))) push(out, match[1]!, "type", index + 1, line)
    else if ((match = line.match(/^(?:var|const)\s+([A-Za-z_]\w*)\b/))) push(out, match[1]!, "variable", index + 1, line)
  }
}

function extractRust(lines: readonly string[], out: Symbol[]) {
  let depth = 0
  let implDepth: number | undefined
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!
    const line = trimmed(raw)
    if (!line || line.startsWith("//")) {
      depth += braceDelta(raw)
      continue
    }
    if (implDepth !== undefined && depth < implDepth) implDepth = undefined
    let rest = line
    let stripped = true
    while (stripped) {
      stripped = false
      const next = rest.replace(/^(?:pub(?:\([^)]*\))?|async|unsafe|extern(?:\s+"[^"]*")?|default|const)\s+/, "")
      if (next !== rest) {
        rest = next
        stripped = true
      }
    }
    let match: RegExpMatchArray | null
    if ((match = rest.match(/^fn\s+([A-Za-z_]\w*)\s*[(<]/)))
      push(out, match[1]!, implDepth !== undefined ? "method" : "function", index + 1, line)
    else if ((match = rest.match(/^struct\s+([A-Za-z_]\w*)/))) push(out, match[1]!, "struct", index + 1, line)
    else if ((match = rest.match(/^enum\s+([A-Za-z_]\w*)/))) push(out, match[1]!, "enum", index + 1, line)
    else if ((match = rest.match(/^trait\s+([A-Za-z_]\w*)/))) push(out, match[1]!, "trait", index + 1, line)
    else if ((match = rest.match(/^type\s+([A-Za-z_]\w*)/))) push(out, match[1]!, "type", index + 1, line)
    else if ((match = rest.match(/^mod\s+([A-Za-z_]\w*)/))) push(out, match[1]!, "module", index + 1, line)
    else if ((match = rest.match(/^(?:const|static)\s+(?:mut\s+)?([A-Z_][A-Z0-9_]*)\b/)))
      push(out, match[1]!, "variable", index + 1, line)
    else if (rest.startsWith("impl") && line.includes("{")) {
      const bodyDepth = depth + braceDelta(raw)
      implDepth = bodyDepth > depth ? bodyDepth : depth + 1
    }
    depth += braceDelta(raw)
  }
}

const CONTROL = /^(?:if|for|while|switch|catch|return|else|do|try|with|lock|using|sizeof|typeof|delete|throw|new)\b/

function extractC(lines: readonly string[], out: Symbol[]) {
  for (let index = 0; index < lines.length; index++) {
    const line = trimmed(lines[index]!)
    if (!line || isComment(line)) continue
    let match: RegExpMatchArray | null
    if ((match = line.match(/^(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data|override|virtual|extern|inline|constexpr|synchronized|native)\s+)*(?:class|record)\s+([A-Za-z_]\w*)/)))
      push(out, match[1]!, "class", index + 1, line)
    else if ((match = line.match(/^(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|override|virtual)\s+)*interface\s+([A-Za-z_]\w*)/)))
      push(out, match[1]!, "interface", index + 1, line)
    else if ((match = line.match(/^(?:typedef\s+)?(?:enum|enum\s+class)\s+([A-Za-z_]\w*)/)))
      push(out, match[1]!, "enum", index + 1, line)
    else if ((match = line.match(/^struct\s+([A-Za-z_]\w*)/))) push(out, match[1]!, "struct", index + 1, line)
    else if ((match = line.match(/^trait\s+([A-Za-z_]\w*)/))) push(out, match[1]!, "trait", index + 1, line)
    else if ((match = line.match(/^(?:typedef\s+)?(?:type|using)\s+([A-Za-z_]\w*)\s*=/)))
      push(out, match[1]!, "type", index + 1, line)
    else if ((match = line.match(/^fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(/)))
      push(out, match[1]!, "function", index + 1, line)
    else if ((match = line.match(/^func\s+([A-Za-z_]\w*)\s*\(/))) push(out, match[1]!, "function", index + 1, line)
    else if ((match = line.match(/^(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|extern|inline|virtual|synchronized|native|constexpr)\s+)*(?:[A-Za-z_][\w:<>,*&\[\]?\s]*?)\s+([A-Za-z_]\w*(?:::\w+)?)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:throws\s+[\w.,\s]+)?\{?\s*$/))) {
      const name = match[1]!
      if (!CONTROL.test(line) && !/^[A-Z_][A-Z0-9_]*$/.test(name))
        push(out, name.includes("::") ? name.slice(name.lastIndexOf("::") + 2) : name, name.includes("::") ? "method" : "function", index + 1, line)
    }
  }
}

function extractSwift(lines: readonly string[], out: Symbol[]) {
  for (let index = 0; index < lines.length; index++) {
    const line = trimmed(lines[index]!)
    let match: RegExpMatchArray | null
    if ((match = line.match(/^(?:(?:public|private|fileprivate|internal|open|final|static|class)\s+)*(?:class|struct|enum|protocol|extension)\s+([A-Za-z_]\w*)/)))
      push(out, match[1]!, match[0].includes("protocol") ? "trait" : match[0].includes("struct") ? "struct" : match[0].includes("enum") ? "enum" : "class", index + 1, line)
    else if ((match = line.match(/^(?:(?:public|private|fileprivate|internal|open|static|class|override|mutating)\s+)*func\s+([A-Za-z_]\w*)\s*[(<]/)))
      push(out, match[1]!, "function", index + 1, line)
  }
}

function extractRuby(lines: readonly string[], out: Symbol[]) {
  for (let index = 0; index < lines.length; index++) {
    const line = trimmed(lines[index]!)
    let match: RegExpMatchArray | null
    if ((match = line.match(/^(?:class|module)\s+([A-Z]\w*)/)))
      push(out, match[1]!, match[0].startsWith("module") ? "module" : "class", index + 1, line)
    else if ((match = line.match(/^def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/))) push(out, match[1]!, "method", index + 1, line)
  }
}

function extractShell(lines: readonly string[], out: Symbol[]) {
  for (let index = 0; index < lines.length; index++) {
    const line = trimmed(lines[index]!)
    let match: RegExpMatchArray | null
    if ((match = line.match(/^function\s+([A-Za-z_]\w*)/))) push(out, match[1]!, "function", index + 1, line)
    else if ((match = line.match(/^([A-Za-z_]\w*)\s*\(\s*\)\s*\{?/))) push(out, match[1]!, "function", index + 1, line)
  }
}

function extractPhp(lines: readonly string[], out: Symbol[]) {
  for (let index = 0; index < lines.length; index++) {
    const line = trimmed(lines[index]!)
    let match: RegExpMatchArray | null
    if ((match = line.match(/^(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/)))
      push(out, match[1]!, line.includes("interface") ? "interface" : line.includes("trait") ? "trait" : line.includes("enum") ? "enum" : "class", index + 1, line)
    else if ((match = line.match(/^(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?([A-Za-z_]\w*)\s*\(/)))
      push(out, match[1]!, "function", index + 1, line)
  }
}

function extractLua(lines: readonly string[], out: Symbol[]) {
  for (let index = 0; index < lines.length; index++) {
    const line = trimmed(lines[index]!)
    const match = line.match(/^(?:local\s+)?function\s+((?:[A-Za-z_]\w*[.:])?[A-Za-z_]\w*)\s*\(/)
    if (match) {
      const name = match[1]!
      push(out, name.includes(":") || name.includes(".") ? name.slice(name.search(/[.:][^.:]*$/)+1) : name, "function", index + 1, line)
    }
  }
}

function extractElixir(lines: readonly string[], out: Symbol[]) {
  for (let index = 0; index < lines.length; index++) {
    const line = trimmed(lines[index]!)
    let match: RegExpMatchArray | null
    if ((match = line.match(/^defmodule\s+([\w.]+)/))) push(out, match[1]!.split(".").pop()!, "module", index + 1, line)
    else if ((match = line.match(/^defp?\s+([a-z_]\w*[!?]?)/))) push(out, match[1]!, "function", index + 1, line)
  }
}

/** Extracts top-level declarations from a source file using deterministic line-based rules. */
export function extractSymbols(path: string, content: string): readonly Symbol[] {
  const language = languageOf(path)
  if (!language) return []
  const lines = content.split(/\r?\n/).slice(0, MAX_LINES)
  const out: Symbol[] = []
  switch (language) {
    case "typescript":
      extractTypescript(lines, out)
      break
    case "python":
      extractPython(lines, out)
      break
    case "go":
      extractGo(lines, out)
      break
    case "rust":
      extractRust(lines, out)
      break
    case "swift":
      extractSwift(lines, out)
      break
    case "ruby":
      extractRuby(lines, out)
      break
    case "shell":
      extractShell(lines, out)
      break
    case "php":
      extractPhp(lines, out)
      break
    case "lua":
      extractLua(lines, out)
      break
    case "elixir":
      extractElixir(lines, out)
      break
    default:
      extractC(lines, out)
  }
  return out
}
