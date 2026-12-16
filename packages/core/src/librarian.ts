export * as Librarian from "./librarian.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { CodeSearch } from "./code-search.js"
import { Wiki } from "./wiki.js"
import type { Kind } from "./wiki/symbols.js"

export class Error extends Schema.TaggedError<Error>()("Librarian.Error", {
  message: Schema.String,
}) {}

export interface ResearchInput {
  readonly question: string
  readonly limit?: number
  readonly path?: string
  readonly extension?: string
  readonly kind?: Kind
  readonly refresh?: boolean
}

export interface Citation {
  readonly id: number
  readonly type: "wiki" | "symbol" | "file"
  readonly path: string
  readonly source?: string
  readonly line?: number
  readonly title: string
  readonly excerpt: string
  readonly score: number
}

export interface WikiSummary {
  readonly status: "refreshed" | "skipped" | "failed"
  readonly written?: number
  readonly pages?: number
  readonly files?: number
  readonly truncated?: boolean
  readonly error?: string
}

export interface ResearchResult {
  readonly question: string
  readonly summary: string
  readonly answerContext: string
  readonly citations: readonly Citation[]
  readonly wiki: WikiSummary
  readonly index: CodeSearch.IndexStatus
  readonly warnings: readonly string[]
  readonly truncated: boolean
}

export interface Interface {
  readonly research: (input: ResearchInput) => Effect.Effect<ResearchResult, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Librarian") {}

const MAX_LIMIT = 20
const DEFAULT_LIMIT = 8

const emptyIndex: CodeSearch.IndexStatus = {
  state: "missing",
  indexedFiles: 0,
  changedFiles: 0,
  missingFromIndex: 0,
  removedFromIndex: 0,
}

const citationLine = (citation: Citation) => {
  if (citation.type === "wiki") {
    const source = citation.source ? ` (source: \`${citation.source}\`)` : ""
    return `wiki page \`${citation.path}\`${source}`
  }
  const location = citation.line === undefined ? citation.path : `${citation.path}:${citation.line}`
  const title = citation.title ? ` ${citation.title}` : ""
  return `\`${location}\`${title}`
}

const renderContext = (question: string, citations: readonly Citation[], warnings: readonly string[]) => {
  const lines = [
    `Research results for: ${question}`,
    "",
    citations.length === 0
      ? "No matching wiki pages or code matches were found."
      : `Citations (${citations.length}):`,
    ...citations.flatMap((citation) => [
      `[${citation.id}] ${citationLine(citation)}`,
      ...(citation.excerpt ? [`    ${citation.excerpt.replace(/\s+/g, " ").trim()}`] : []),
    ]),
    "",
    "Answer the question using these sources and cite them as [n]. Cite file paths with line numbers and wiki page paths. If the evidence is insufficient, say so plainly.",
  ]
  if (warnings.length > 0) {
    lines.push("", "Warnings:", ...warnings.map((warning) => `- ${warning}`))
  }
  return lines.join("\n")
}

interface DraftCitation {
  readonly citation: Omit<Citation, "id">
  readonly priority: number
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const wiki = yield* Wiki.Service
    const codeSearch = yield* CodeSearch.Service

    const research = Effect.fn("Librarian.research")(function* (input: ResearchInput) {
      const question = input.question.trim()
      if (!question) return yield* Effect.fail(new Error({ message: "Question must not be empty." }))
      const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(input.limit ?? DEFAULT_LIMIT)))
      const warnings: string[] = []

      let wikiSummary: WikiSummary
      if (input.refresh === false) {
        wikiSummary = { status: "skipped" }
      } else {
        wikiSummary = yield* wiki.refresh({}).pipe(
          Effect.match({
            onSuccess: (result): WikiSummary => ({
              status: "refreshed",
              written: result.written,
              pages: result.pages,
              files: result.files,
              truncated: result.truncated,
            }),
            onFailure: (error): WikiSummary => ({ status: "failed", error: error.message }),
          }),
        )
      }

      const wikiHits = yield* wiki.search({ query: question, limit: Math.min(20, limit * 2) }).pipe(
        Effect.match({
          onSuccess: (result) => result.results,
          onFailure: (error) => {
            warnings.push(`Wiki search unavailable: ${error.message}`)
            return []
          },
        }),
      )

      const codeResult = yield* codeSearch
        .search({
          query: question,
          limit: Math.min(30, limit * 2),
          ...(input.path === undefined ? {} : { path: input.path }),
          ...(input.extension === undefined ? {} : { extension: input.extension }),
          ...(input.kind === undefined ? {} : { kind: input.kind }),
        })
        .pipe(
          Effect.match({
            onSuccess: (result) => result,
            onFailure: (error) => {
              warnings.push(`Code search unavailable: ${error.message}`)
              return undefined
            },
          }),
        )

      const drafts: DraftCitation[] = []
      for (const hit of wikiHits) {
        drafts.push({
          priority: 0,
          citation: {
            type: "wiki",
            path: hit.path,
            ...(hit.source === undefined ? {} : { source: hit.source }),
            title: `${hit.title} (wiki page)`,
            excerpt: hit.snippet,
            score: hit.score,
          },
        })
      }
      for (const result of codeResult?.results ?? []) {
        const type: Citation["type"] = result.type === "symbol" ? "symbol" : "file"
        const title =
          result.type === "symbol" && result.symbol
            ? `— symbol \`${result.symbol.name}\` (${result.symbol.kind})`
            : result.type === "path"
              ? "— file path match"
              : ""
        drafts.push({
          priority: result.type === "symbol" ? 1 : result.type === "path" ? 2 : 3,
          citation: {
            type,
            path: result.path,
            ...(result.type === "path" ? {} : { line: result.line }),
            title,
            excerpt: result.snippet,
            score: result.score,
          },
        })
      }

      drafts.sort(
        (a, b) =>
          b.citation.score - a.citation.score ||
          a.priority - b.priority ||
          (a.citation.path < b.citation.path ? -1 : a.citation.path > b.citation.path ? 1 : 0) ||
          (a.citation.line ?? 0) - (b.citation.line ?? 0),
      )
      const seen = new Set<string>()
      const picked: Citation[] = []
      for (const draft of drafts) {
        if (picked.length >= limit) break
        const key = `${draft.citation.type}:${draft.citation.path}:${draft.citation.line ?? ""}`
        if (seen.has(key)) continue
        seen.add(key)
        picked.push({ id: picked.length + 1, ...draft.citation })
      }

      const wikiCount = picked.filter((citation) => citation.type === "wiki").length
      const codeCount = picked.length - wikiCount
      const summary =
        picked.length === 0
          ? `No cited evidence found for "${question}".`
          : `Found ${picked.length} citation${picked.length === 1 ? "" : "s"} (${wikiCount} wiki, ${codeCount} code) for "${question}".`
      return {
        question,
        summary,
        answerContext: renderContext(question, picked, warnings),
        citations: picked,
        wiki: wikiSummary,
        index: codeResult?.index ?? emptyIndex,
        warnings,
        truncated: wikiSummary.truncated === true || codeResult?.truncated === true,
      } satisfies ResearchResult
    })

    return Service.of({ research })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [CodeSearch.node, Wiki.node],
})
