import { projectDirectory } from "@opencode/util/profile"
import { Option, Schema } from "effect"
import type { ScanResult, ScannedFile } from "./scan.js"
import type { Symbol } from "./symbols.js"

export const WIKI_DIRECTORY = projectDirectory + "/wiki"

export const LIMITS = {
  maxPageBytes: 48 * 1024,
  maxManifestBytes: 2 * 1024 * 1024,
  maxDocBytes: 40 * 1024,
  maxPreviewLines: 40,
  maxPreviewBytes: 8 * 1024,
  maxSymbolsOnPage: 800,
  maxIndexEntries: 500,
  maxSearchPages: 1_500,
  maxSearchReadBytes: 24 * 1024 * 1024,
  maxSearchSnippetBytes: 240,
} as const

export const PAGE_KINDS = ["index", "symbols", "doc", "code"] as const
export const PageKindSchema = Schema.Literals(PAGE_KINDS)
export type PageKind = typeof PageKindSchema.Type

export const ManifestPageSchema = Schema.Struct({
  path: Schema.String,
  kind: PageKindSchema,
  title: Schema.String,
  bytes: Schema.Number,
  source: Schema.optionalKey(Schema.String),
  hash: Schema.optionalKey(Schema.String),
})
export type ManifestPage = typeof ManifestPageSchema.Type

export const ManifestFileSchema = Schema.Struct({
  hash: Schema.String,
  kind: Schema.Literals(["doc", "code"]),
  page: Schema.String,
})
export type ManifestFile = typeof ManifestFileSchema.Type

export const ManifestSchema = Schema.Struct({
  version: Schema.Literal(1),
  generator: Schema.Literal("opencode-wiki"),
  files: Schema.Record(Schema.String, ManifestFileSchema),
  pages: Schema.Array(ManifestPageSchema),
})
export type Manifest = typeof ManifestSchema.Type

export interface BuiltPage {
  readonly path: string
  readonly kind: PageKind
  readonly title: string
  readonly bytes: number
  readonly content: string
  readonly source?: string
  readonly hash?: string
}

const UTF8 = new TextDecoder("utf-8", { fatal: false })

export function isSafeLogicalPath(value: string, maxLength = 512): boolean {
  if (!value || value.length > maxLength) return false
  if (value.startsWith("/") || value.endsWith("/")) return false
  if (value.includes("\\") || value.includes("\0")) return false
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return false
  }
  for (const segment of value.split("/")) {
    if (!segment || segment === "." || segment === "..") return false
    if (segment.includes(":")) return false
  }
  return true
}

export function isSafePagePath(value: string, maxLength = 512): boolean {
  if (!isSafeLogicalPath(value, maxLength)) return false
  if (value === "index.md" || value === "symbols.md") return true
  if (!value.startsWith("docs/") && !value.startsWith("code/")) return false
  return value.length > "docs/".length + 3 && value.endsWith(".md")
}

export function pagePathFor(file: Pick<ScannedFile, "kind" | "path">): string {
  if (file.kind === "doc") return `docs/${file.path.endsWith(".md") ? file.path : `${file.path}.md`}`
  return `code/${file.path}.md`
}

export function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8")
}

export function truncateBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  const bytes = Buffer.from(value, "utf8")
  if (bytes.length <= maxBytes) return value
  let end = maxBytes
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return UTF8.decode(bytes.subarray(0, end))
}

export function capPage(content: string, maxBytes = LIMITS.maxPageBytes): string {
  if (byteLength(content) <= maxBytes) return content
  const suffix = `\n\n<!-- wiki page truncated at ${maxBytes} bytes -->\n`
  return truncateBytes(content, Math.max(0, maxBytes - byteLength(suffix))) + suffix
}

function fence(text: string, language = "text"): string {
  let longest = 0
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  const marker = "`".repeat(Math.max(3, longest + 1))
  return `${marker}${language}\n${text}\n${marker}`
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim()

const escapeCell = (value: string) => oneLine(value).replaceAll("|", "\\|").replaceAll("`", "'")

function buildIndexPage(scan: ScanResult, pages: readonly BuiltPage[], files: readonly ScannedFile[]): string {
  const docs = files.filter((file) => file.kind === "doc")
  const code = files.filter((file) => file.kind === "code")
  const symbols = code.reduce((total, file) => total + file.symbols.length, 0)
  const lines = [
    "# Workspace Wiki",
    "",
    "Deterministic, bounded snapshot of workspace documentation and code symbols.",
    "",
    `- Source files: ${files.length} (${docs.length} docs, ${code.length} code)`,
    `- Symbols: ${symbols}`,
    `- Pages: ${pages.length}`,
    `- Scan truncated: ${scan.truncated ? "yes" : "no"}`,
    `- Skipped: ${scan.skipped.ignored} ignored, ${scan.skipped.symlinks} symlinks, ${scan.skipped.binary} binary, ${scan.skipped.tooLarge} too large, ${scan.skipped.unsupported} unsupported`,
    "",
    "## Documentation",
    "",
  ]
  if (docs.length === 0) lines.push("_No documentation files found._")
  const docLimit = Math.min(docs.length, LIMITS.maxIndexEntries)
  for (const file of docs.slice(0, docLimit)) {
    lines.push(`- \`${pagePathFor({ kind: "doc", path: file.path })}\` — source \`${file.path}\` (${file.size} bytes)`)
  }
  if (docs.length > docLimit) lines.push(`- … ${docs.length - docLimit} more documentation files omitted`)
  lines.push("", "## Code", "")
  if (code.length === 0) lines.push("_No code files found._")
  const codeLimit = Math.min(code.length, LIMITS.maxIndexEntries)
  for (const file of code.slice(0, codeLimit)) {
    lines.push(`- \`code/${file.path}.md\` — source \`${file.path}\` (${file.symbols.length} symbols)`)
  }
  if (code.length > codeLimit) lines.push(`- … ${code.length - codeLimit} more code files omitted`)
  lines.push(
    "",
    "## Other Pages",
    "",
    "- index.md — this overview",
    "- symbols.md — cross-file symbol index",
    "",
  )
  return lines.join("\n")
}

function renderSymbolRow(file: ScannedFile, symbol: Symbol): string {
  return `| \`${symbol.name}\` | ${symbol.kind} | \`${file.path}:${symbol.line}\` | \`${escapeCell(symbol.signature)}\` |`
}

function buildSymbolsPage(files: readonly ScannedFile[]): string {
  const counts = new Map<string, number>()
  let total = 0
  for (const file of files) {
    for (const symbol of file.symbols) {
      total++
      counts.set(symbol.kind, (counts.get(symbol.kind) ?? 0) + 1)
    }
  }
  const lines = [
    "# Symbol Index",
    "",
    `Total symbols: ${total}`,
    "",
    ...Array.from(counts.entries())
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([kind, count]) => `- ${kind}: ${count}`),
    "",
    "| Symbol | Kind | Location | Signature |",
    "| --- | --- | --- | --- |",
  ]
  let shown = 0
  for (const file of files) {
    for (const symbol of file.symbols) {
      if (shown >= LIMITS.maxSymbolsOnPage) {
        lines.push("", `_Symbol list truncated after ${shown} entries; ${total - shown} omitted._`)
        return lines.join("\n")
      }
      lines.push(renderSymbolRow(file, symbol))
      shown++
    }
  }
  if (shown === 0) lines.push("", "_No symbols found._")
  return lines.join("\n")
}

function buildDocPage(file: ScannedFile): string {
  const body = truncateBytes(file.text, LIMITS.maxDocBytes)
  const truncated = body.length < file.text.length
  return [
    `# \`${file.path}\``,
    "",
    `- Source: \`${file.path}\``,
    "- Kind: doc",
    `- SHA-256: \`${file.hash}\``,
    "",
    "---",
    "",
    body,
    ...(truncated ? ["", "<!-- document body truncated at page limit -->", ""] : []),
  ].join("\n")
}

function buildCodePage(file: ScannedFile): string {
  const lines = [
    `# \`${file.path}\``,
    "",
    `- Source: \`${file.path}\``,
    `- Language: ${file.language ?? "unknown"}`,
    `- SHA-256: \`${file.hash}\``,
    `- Symbols: ${file.symbols.length}`,
    "",
    "## Symbols",
    "",
  ]
  if (file.symbols.length === 0) lines.push("_No symbols detected._")
  else {
    const limit = Math.min(file.symbols.length, 200)
    for (const symbol of file.symbols.slice(0, limit)) {
      lines.push(
        `- \`${symbol.kind}\` **${symbol.name}** — line ${symbol.line}`,
        `  \`${oneLine(symbol.signature).replaceAll("`", "'")}\``,
      )
    }
    if (file.symbols.length > limit) lines.push(`- … ${file.symbols.length - limit} more symbols omitted`)
  }
  lines.push("", "## Preview", "")
  const sourceLines = file.text.split(/\r?\n/)
  const preview = sourceLines.slice(0, LIMITS.maxPreviewLines).join("\n")
  const bounded = truncateBytes(preview, LIMITS.maxPreviewBytes)
  lines.push(fence(bounded, file.language && /^[a-z0-9+-]+$/.test(file.language) ? file.language : "text"))
  if (sourceLines.length > LIMITS.maxPreviewLines || bounded.length < preview.length) {
    lines.push("", `_Preview truncated to ${LIMITS.maxPreviewLines} lines / ${LIMITS.maxPreviewBytes} bytes._`)
  }
  return lines.join("\n")
}

/** Builds every wiki page deterministically from a scan result. */
export function buildPages(scan: ScanResult): readonly BuiltPage[] {
  const files = scan.files
  const pages: BuiltPage[] = []
  for (const file of files) {
    const content = capPage(file.kind === "doc" ? buildDocPage(file) : buildCodePage(file))
    pages.push({
      path: pagePathFor(file),
      kind: file.kind,
      title: file.path,
      source: file.path,
      hash: file.hash,
      bytes: byteLength(content),
      content,
    })
  }
  const indexContent = capPage(buildIndexPage(scan, pages, files))
  const symbolsContent = capPage(buildSymbolsPage(files))
  const staticPages: BuiltPage[] = [
    {
      path: "index.md",
      kind: "index",
      title: "Workspace Wiki",
      bytes: byteLength(indexContent),
      content: indexContent,
    },
    {
      path: "symbols.md",
      kind: "symbols",
      title: "Symbol Index",
      bytes: byteLength(symbolsContent),
      content: symbolsContent,
    },
  ]
  return [...staticPages, ...pages].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function buildManifest(files: readonly ScannedFile[], pages: readonly BuiltPage[]): Manifest {
  const records: Record<string, ManifestFile> = {}
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    records[file.path] = { hash: file.hash, kind: file.kind, page: pagePathFor(file) }
  }
  return {
    version: 1,
    generator: "opencode-wiki",
    files: records,
    pages: [...pages]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map((page) => ({
        path: page.path,
        kind: page.kind,
        title: page.title,
        bytes: page.bytes,
        ...(page.source === undefined ? {} : { source: page.source }),
        ...(page.hash === undefined ? {} : { hash: page.hash }),
      })),
  }
}

export function serializeManifest(manifest: Manifest): string {
  return JSON.stringify(manifest, null, 2) + "\n"
}

const decodeManifestSchema = Schema.decodeUnknownOption(Schema.fromJsonString(ManifestSchema))

export function decodeManifest(text: string): Manifest | undefined {
  if (byteLength(text) > LIMITS.maxManifestBytes) return undefined
  const manifest = Option.getOrUndefined(decodeManifestSchema(text))
  if (!manifest) return undefined
  for (const page of manifest.pages) {
    if (!isSafePagePath(page.path)) return undefined
    if (page.kind === "index" && page.path !== "index.md") return undefined
    if (page.kind === "symbols" && page.path !== "symbols.md") return undefined
    if (page.kind === "doc" && !page.path.startsWith("docs/")) return undefined
    if (page.kind === "code" && !page.path.startsWith("code/")) return undefined
    if (page.source !== undefined && !isSafeLogicalPath(page.source)) return undefined
  }
  for (const [source, record] of Object.entries(manifest.files)) {
    if (!isSafeLogicalPath(source)) return undefined
    if (!isSafePagePath(record.page)) return undefined
    const expected =
      record.kind === "doc"
        ? `docs/${source.endsWith(".md") ? source : `${source}.md`}`
        : `code/${source}.md`
    if (record.page !== expected) return undefined
  }
  const seen = new Set<string>()
  for (const page of manifest.pages) {
    if (seen.has(page.path)) return undefined
    seen.add(page.path)
  }
  return manifest
}

export interface PageDocument {
  readonly page: ManifestPage
  readonly content: string
}

export interface PageSearchHit {
  readonly path: string
  readonly kind: PageKind
  readonly title: string
  readonly source?: string
  readonly score: number
  readonly snippet: string
}

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "how", "does", "do", "is", "are", "was",
  "were", "what", "where", "when", "why", "who", "with", "this", "that", "it", "from", "by", "as", "at",
  "be", "can", "about", "into", "over", "under",
])

export function tokenizeQuery(query: string): readonly string[] {
  const raw = query
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length > 0)
  const meaningful = raw.filter((token) => token.length > 1 && !STOPWORDS.has(token))
  const tokens = meaningful.length > 0 ? meaningful : raw
  return Array.from(new Set(tokens)).slice(0, 8)
}

const occurrences = (haystack: string, needle: string, cap = 20) => {
  if (!needle) return 0
  let count = 0
  let index = 0
  while (count < cap) {
    const found = haystack.indexOf(needle, index)
    if (found === -1) break
    count++
    index = found + needle.length
  }
  return count
}

export function excerpt(content: string, query: string, maxBytes = LIMITS.maxSearchSnippetBytes): string {
  const flat = content.replace(/\s+/g, " ").trim()
  if (!flat) return ""
  const lower = flat.toLowerCase()
  const tokens = tokenizeQuery(query)
  const phrase = query.trim().toLowerCase()
  let index = phrase ? lower.indexOf(phrase) : -1
  if (index === -1) {
    for (const token of tokens) {
      const found = lower.indexOf(token)
      if (found !== -1 && (index === -1 || found < index)) index = found
    }
  }
  if (index === -1) {
    if (byteLength(flat) <= maxBytes) return flat
    return truncateBytes(flat, maxBytes - 3) + "…"
  }
  const radius = Math.floor(maxBytes / 2)
  const start = Math.max(0, index - radius)
  const end = Math.min(flat.length, index + radius)
  const slice = flat.slice(start, end)
  const bounded = truncateBytes(slice, maxBytes - 4)
  return (start > 0 ? "…" : "") + bounded + (end < flat.length ? "…" : "")
}

export function rankPages(query: string, documents: readonly PageDocument[], limit: number): readonly PageSearchHit[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const tokens = tokenizeQuery(query)
  const hits: PageSearchHit[] = []
  for (const { page, content } of documents) {
    const title = page.title.toLowerCase()
    const pagePath = page.path.toLowerCase()
    const source = (page.source ?? "").toLowerCase()
    const body = content.toLowerCase()
    let score = 0
    let covered = 0
    if (title.includes(q)) score += 120
    if (pagePath.includes(q)) score += 90
    if (source && source.includes(q)) score += 80
    const bodyPhrase = occurrences(body, q, 5)
    if (bodyPhrase > 0) score += 40 + bodyPhrase * 2
    for (const token of tokens) {
      let matched = false
      if (title.includes(token)) {
        score += 12
        matched = true
      }
      if (pagePath.includes(token)) {
        score += 10
        matched = true
      }
      if (source.includes(token)) {
        score += 8
        matched = true
      }
      const inBody = occurrences(body, token, 5)
      if (inBody > 0) {
        score += 3 * inBody
        matched = true
      }
      if (matched) covered++
    }
    if (covered === 0) continue
    score += Math.round((covered / Math.max(1, tokens.length)) * 20)
    if (covered === tokens.length) score += 15
    hits.push({
      path: page.path,
      kind: page.kind,
      title: page.title,
      ...(page.source === undefined ? {} : { source: page.source }),
      score,
      snippet: excerpt(content, query),
    })
  }
  return hits
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, limit)
}
