export * as CodeSearch from "./code-search.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { eq } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import { CodeIndexFileTable } from "./code-index/sql.js"
import { Database } from "./database/database.js"
import { Environment } from "./environment/index.js"
import { Location } from "./location.js"
import { scanWorkspace, type ScannedFile } from "./wiki/scan.js"
import { excerpt, tokenizeQuery } from "./wiki/store.js"
import { KINDS, type Kind, type Symbol } from "./wiki/symbols.js"

export class Error extends Schema.TaggedError<Error>()("CodeSearch.Error", {
  message: Schema.String,
}) {}

export const IndexState = Schema.Literals(["missing", "stale", "fresh"])
export type IndexState = typeof IndexState.Type

export interface SearchInput {
  readonly query?: string
  readonly path?: string
  readonly extension?: string
  readonly symbol?: string
  readonly kind?: Kind
  readonly limit?: number
}

export interface IndexStatus {
  readonly state: IndexState
  readonly indexedFiles: number
  readonly changedFiles: number
  readonly missingFromIndex: number
  readonly removedFromIndex: number
}

export interface CodeMatch {
  readonly type: "symbol" | "path" | "content"
  readonly path: string
  readonly score: number
  readonly line: number
  readonly endLine: number
  readonly snippet: string
  readonly symbol?: {
    readonly name: string
    readonly kind: Kind
    readonly line: number
    readonly signature: string
  }
  readonly language?: string
}

export interface SearchResult {
  readonly results: readonly CodeMatch[]
  readonly index: IndexStatus
  readonly scannedFiles: number
  readonly truncated: boolean
}

export interface Interface {
  readonly search: (input: SearchInput) => Effect.Effect<SearchResult, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CodeSearch") {}

const MAX_FILES = 2_000
const MAX_LIMIT = 50
const DEFAULT_LIMIT = 20
const MAX_CONTENT_HITS_PER_FILE = 4
const MAX_CONTENT_CANDIDATES = 2_000
const MAX_LINES_PER_FILE = 20_000
const MAX_SNIPPET_BYTES = 240

const normalizePrefix = (value: string | undefined) =>
  value?.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "")

const normalizeExtension = (value: string | undefined) =>
  value?.trim().toLowerCase().replace(/^\./, "").replace(/^\*+/, "")

const symbolKind = (value: string | undefined): Kind | undefined =>
  value === undefined ? undefined : KINDS.find((kind) => kind === value)

const pathMatchesPrefix = (path: string, prefix: string) =>
  !prefix || path === prefix || path.startsWith(prefix + "/")

const extensionOf = (path: string) => {
  const base = path.slice(path.lastIndexOf("/") + 1)
  const dot = base.lastIndexOf(".")
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ""
}

const compareCodepoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const lineSnippet = (line: string, query: string) => {
  const normalized = line.trim()
  if (!normalized) return ""
  return excerpt(normalized, query, MAX_SNIPPET_BYTES)
}

const symbolScore = (
  file: ScannedFile,
  symbol: Symbol,
  query: string,
  tokens: readonly string[],
): number | undefined => {
  const name = symbol.name.toLowerCase()
  const signature = symbol.signature.toLowerCase()
  const path = file.path.toLowerCase()
  let score = 0
  if (query) {
    let matched = false
    if (name === query) {
      score += 160
      matched = true
    } else if (name.includes(query)) {
      score += 105 + (name.startsWith(query) ? 15 : 0)
      matched = true
    }
    if (query.length > 2 && signature.includes(query)) {
      score += 20
      matched = true
    }
    let covered = 0
    for (const token of tokens) {
      if (name === token) {
        score += 85
        matched = true
        covered++
      } else if (name.startsWith(token)) {
        score += 65
        matched = true
        covered++
      } else if (name.includes(token)) {
        score += 45
        matched = true
        covered++
      } else if (signature.includes(token)) {
        score += 15
        matched = true
        covered++
      } else if (path.includes(token)) {
        score += 6
        matched = true
        covered++
      }
    }
    if (!matched) return undefined
    score += Math.round((covered / Math.max(1, tokens.length)) * 20)
    if (covered === tokens.length) score += 15
  } else {
    score = 50
  }
  return score
}

const pathScore = (file: ScannedFile, query: string, tokens: readonly string[]): number | undefined => {
  if (!query) return 10
  const lowerPath = file.path.toLowerCase()
  const base = lowerPath.slice(lowerPath.lastIndexOf("/") + 1)
  let score = 0
  let matched = false
  if (base === query) score += 120
  else if (base.includes(query)) {
    score += 90
    matched = true
  }
  if (lowerPath.includes(query)) {
    score += 60
    matched = true
  }
  let covered = 0
  for (const token of tokens) {
    if (base.includes(token)) {
      score += 35
      matched = true
      covered++
    } else if (lowerPath.includes(token)) {
      score += 18
      matched = true
      covered++
    }
  }
  if (!matched) return undefined
  score += Math.round((covered / Math.max(1, tokens.length)) * 20)
  if (covered === tokens.length) score += 10
  return score
}

const contentScore = (line: string, query: string, tokens: readonly string[]): number | undefined => {
  if (!line.trim()) return undefined
  const lower = line.toLowerCase()
  let score = 0
  let matchedTokens = 0
  const phrase = lower.includes(query) ? Math.min(4, lower.split(query).length - 1) : 0
  if (phrase > 0) {
    score += 32 + phrase * 5
  }
  for (const token of tokens) {
    if (!lower.includes(token)) continue
    matchedTokens++
    score += 7
    score += Math.min(3, lower.split(token).length - 1) * 2
  }
  if (!phrase && matchedTokens === 0) return undefined
  const minimum = Math.max(1, Math.ceil(tokens.length / 2))
  if (!phrase && matchedTokens < minimum) return undefined
  score += Math.round((matchedTokens / Math.max(1, tokens.length)) * 15)
  return score
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const db = (yield* Database.Service).db

    const indexStatus = Effect.fnUntraced(function* (files: readonly ScannedFile[]) {
      const rows = yield* db
        .select({ path: CodeIndexFileTable.path, hash: CodeIndexFileTable.hash })
        .from(CodeIndexFileTable)
        .where(eq(CodeIndexFileTable.project_id, location.project.id))
        .all()
        .pipe(
          Effect.catchCause(() => Effect.succeed([])),
        )
      if (rows.length === 0) {
        return {
          state: "missing",
          indexedFiles: 0,
          changedFiles: 0,
          missingFromIndex: files.length,
          removedFromIndex: 0,
        } satisfies IndexStatus
      }
      const indexed = new Map(rows.map((row) => [row.path, row.hash]))
      let changedFiles = 0
      let missingFromIndex = 0
      for (const file of files) {
        const hash = indexed.get(file.path)
        if (hash === undefined) missingFromIndex++
        else if (hash !== file.hash) changedFiles++
      }
      const seen = new Set(files.map((file) => file.path))
      let removedFromIndex = 0
      for (const path of indexed.keys()) if (!seen.has(path)) removedFromIndex++
      const state: IndexState = changedFiles + missingFromIndex + removedFromIndex > 0 ? "stale" : "fresh"
      return {
        state,
        indexedFiles: rows.length,
        changedFiles,
        missingFromIndex,
        removedFromIndex,
      } satisfies IndexStatus
    })

    const search = Effect.fn("CodeSearch.search")(function* (input: SearchInput) {
      const query = input.query?.trim().toLowerCase() ?? ""
      const symbolFilter = input.symbol?.trim().toLowerCase() ?? ""
      const prefix = normalizePrefix(input.path) ?? ""
      const extension = normalizeExtension(input.extension) ?? ""
      const kind = symbolKind(input.kind)
      if (input.kind !== undefined && kind === undefined) {
        return yield* Effect.fail(new Error({ message: `Unknown symbol kind "${input.kind}". Expected one of: ${KINDS.join(", ")}.` }))
      }
      if (!query && !symbolFilter && !prefix && !extension && kind === undefined) {
        return yield* Effect.fail(new Error({ message: "Provide a query, symbol, path, extension, or kind to search." }))
      }
      const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(input.limit ?? DEFAULT_LIMIT)))
      const scan = yield* scanWorkspace(environment, location.directory, {
        maxFiles: MAX_FILES,
      }).pipe(Effect.mapError((failed) => new Error({ message: failed.message })))

      const files = scan.files.filter(
        (file) =>
          pathMatchesPrefix(file.path, prefix) &&
          (!extension || extensionOf(file.path) === extension),
      )
      const tokens = tokenizeQuery(query || symbolFilter)
      const symbolsOnly = symbolFilter !== "" || kind !== undefined
      const candidates: { match: CodeMatch; order: number }[] = []
      let truncated = scan.truncated
      let contentCandidates = 0
      const symbolLines = new Set<string>()
      let order = 0

      for (const file of files) {
        if (kind !== undefined || symbolFilter) {
          for (const symbol of file.symbols) {
            if (kind !== undefined && symbol.kind !== kind) continue
            const lowerName = symbol.name.toLowerCase()
            if (symbolFilter && !lowerName.includes(symbolFilter)) continue
            if (query) {
              const score = symbolScore(file, symbol, query, tokens)
              if (score === undefined) continue
              candidates.push({
                order: order++,
                match: {
                  type: "symbol",
                  path: file.path,
                  score,
                  line: symbol.line,
                  endLine: symbol.line,
                  snippet: symbol.signature,
                  symbol: { name: symbol.name, kind: symbol.kind, line: symbol.line, signature: symbol.signature },
                  ...(file.language === undefined ? {} : { language: file.language }),
                },
              })
              symbolLines.add(`${file.path}:${symbol.line}`)
            } else {
              candidates.push({
                order: order++,
                match: {
                  type: "symbol",
                  path: file.path,
                  score: 50,
                  line: symbol.line,
                  endLine: symbol.line,
                  snippet: symbol.signature,
                  symbol: { name: symbol.name, kind: symbol.kind, line: symbol.line, signature: symbol.signature },
                  ...(file.language === undefined ? {} : { language: file.language }),
                },
              })
              symbolLines.add(`${file.path}:${symbol.line}`)
            }
          }
        } else {
          for (const symbol of file.symbols) {
            const score = symbolScore(file, symbol, query, tokens)
            if (score === undefined) continue
            candidates.push({
              order: order++,
              match: {
                type: "symbol",
                path: file.path,
                score,
                line: symbol.line,
                endLine: symbol.line,
                snippet: symbol.signature,
                symbol: { name: symbol.name, kind: symbol.kind, line: symbol.line, signature: symbol.signature },
                ...(file.language === undefined ? {} : { language: file.language }),
              },
            })
            symbolLines.add(`${file.path}:${symbol.line}`)
          }
        }

        if (!symbolsOnly) {
          const pScore = pathScore(file, query, tokens)
          if (pScore !== undefined) {
            candidates.push({
              order: order++,
              match: {
                type: "path",
                path: file.path,
                score: pScore,
                line: 1,
                endLine: 1,
                snippet: file.path,
                ...(file.language === undefined ? {} : { language: file.language }),
              },
            })
          }
          if (query) {
            const lines = file.text.split(/\r?\n/)
            let hits = 0
            for (let index = 0; index < lines.length && index < MAX_LINES_PER_FILE; index++) {
              const line = lines[index]!
              if (symbolLines.has(`${file.path}:${index + 1}`)) continue
              const score = contentScore(line, query, tokens)
              if (score === undefined) continue
              if (contentCandidates >= MAX_CONTENT_CANDIDATES) {
                truncated = true
                break
              }
              contentCandidates++
              candidates.push({
                order: order++,
                match: {
                  type: "content",
                  path: file.path,
                  score,
                  line: index + 1,
                  endLine: index + 1,
                  snippet: lineSnippet(line, query),
                  ...(file.language === undefined ? {} : { language: file.language }),
                },
              })
              hits++
              if (hits >= MAX_CONTENT_HITS_PER_FILE) break
            }
            if (lines.length > MAX_LINES_PER_FILE) truncated = true
          }
        }
      }

      const priority = (type: CodeMatch["type"]) => (type === "symbol" ? 0 : type === "path" ? 1 : 2)
      const sorted = candidates
        .sort(
          (a, b) =>
            b.match.score - a.match.score ||
            priority(a.match.type) - priority(b.match.type) ||
            compareCodepoint(a.match.path, b.match.path) ||
            a.match.line - b.match.line ||
            a.order - b.order,
        )
        .map((item) => item.match)

      const index = yield* indexStatus(scan.files)
      return {
        results: sorted.slice(0, limit),
        index,
        scannedFiles: files.length,
        truncated,
      } satisfies SearchResult
    })

    return Service.of({ search })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Database.node, Environment.node, Location.node],
})
