export * as WikiPlugin from "./wiki.js"

import { projectDirectory } from "@opencode/util/profile"
import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { CodeSearch } from "../code-search.js"
import { Librarian } from "../librarian.js"
import { Permission } from "../permission.js"
import { Wiki } from "../wiki.js"
import { KINDS } from "../wiki/symbols.js"

const PageKind = Schema.Literals(["index", "symbols", "doc", "code"])
const SymbolKind = Schema.Literals(KINDS)
const Limit = (max: number) => Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(max))
const failure = (prefix: string, error: unknown) =>
  new ToolFailure({
    message: error instanceof Error && error.message ? `${prefix}: ${error.message}` : prefix,
    error,
  })

const RefreshInput = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Rebuild every page even when the source file is unchanged. Default false.",
  }),
  maxFiles: Schema.optionalKey(Limit(5_000)).annotate({
    description: "Maximum number of workspace files to scan in this run. Default 1200.",
  }),
})

const RefreshOutput = Schema.Struct({
  status: Schema.Literals(["rebuilt", "updated", "unchanged"]),
  files: Schema.Number,
  docs: Schema.Number,
  code: Schema.Number,
  symbols: Schema.Number,
  pages: Schema.Number,
  written: Schema.Number,
  removed: Schema.Number,
  unchanged: Schema.Number,
  truncated: Schema.Boolean,
  directory: Schema.String,
})

const SearchInput = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Words or phrases to find across wiki pages.",
  }),
  limit: Schema.optionalKey(Limit(20)).annotate({ description: "Maximum number of pages to return. Default 8." }),
  kind: Schema.optionalKey(PageKind).annotate({ description: "Restrict search to one page kind." }),
  path: Schema.optionalKey(Schema.String).annotate({
    description: "Restrict results to pages whose wiki path or source file starts with this prefix.",
  }),
})

const SearchOutput = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      kind: PageKind,
      title: Schema.String,
      source: Schema.optionalKey(Schema.String),
      score: Schema.Number,
      snippet: Schema.String,
    }),
  ),
  pagesSearched: Schema.Number,
  truncated: Schema.Boolean,
})

const ReadInput = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Wiki page path from wiki_search or librarian, such as docs/README.md or index.md.",
  }),
  maxBytes: Schema.optionalKey(Limit(65_536)).annotate({
    description: "Maximum bytes of page content to return. Default 16384.",
  }),
})

const ReadOutput = Schema.Struct({
  path: Schema.String,
  kind: PageKind,
  title: Schema.String,
  source: Schema.optionalKey(Schema.String),
  bytes: Schema.Number,
  content: Schema.String,
  truncated: Schema.Boolean,
})

const ResearchInput = Schema.Struct({
  question: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "The workspace question to answer with cited wiki pages and code matches.",
  }),
  limit: Schema.optionalKey(Limit(20)).annotate({ description: "Maximum citations to return. Default 8." }),
  path: Schema.optionalKey(Schema.String).annotate({
    description: "Restrict code matches to this project-relative file or directory prefix.",
  }),
  extension: Schema.optionalKey(Schema.String).annotate({
    description: "Restrict code matches to one file extension, such as ts or rs.",
  }),
  kind: Schema.optionalKey(SymbolKind).annotate({ description: "Restrict symbol matches to one symbol kind." }),
  refresh: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Refresh the wiki before researching. Default true; set false to use the stored wiki as is.",
  }),
})

const IndexInfo = Schema.Struct({
  state: Schema.Literals(["missing", "stale", "fresh"]),
  indexedFiles: Schema.Number,
  changedFiles: Schema.Number,
  missingFromIndex: Schema.Number,
  removedFromIndex: Schema.Number,
})

const ResearchOutput = Schema.Struct({
  question: Schema.String,
  summary: Schema.String,
  answerContext: Schema.String,
  citations: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      type: Schema.Literals(["wiki", "symbol", "file"]),
      path: Schema.String,
      source: Schema.optionalKey(Schema.String),
      line: Schema.optionalKey(Schema.Number),
      title: Schema.String,
      excerpt: Schema.String,
      score: Schema.Number,
    }),
  ),
  wiki: Schema.Struct({
    status: Schema.Literals(["refreshed", "skipped", "failed"]),
    written: Schema.optionalKey(Schema.Number),
    pages: Schema.optionalKey(Schema.Number),
    files: Schema.optionalKey(Schema.Number),
    truncated: Schema.optionalKey(Schema.Boolean),
    error: Schema.optionalKey(Schema.String),
  }),
  index: IndexInfo,
  warnings: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
})

const CodeSearchInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Lexical text to find in symbols, file paths and file contents.",
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description: "Restrict results to this project-relative file or directory prefix.",
  }),
  extension: Schema.optionalKey(Schema.String).annotate({
    description: "Restrict results to one file extension, such as ts or rs.",
  }),
  symbol: Schema.optionalKey(Schema.String).annotate({
    description: "Find symbols whose name matches this text.",
  }),
  kind: Schema.optionalKey(SymbolKind).annotate({ description: "Restrict symbol matches to one symbol kind." }),
  limit: Schema.optionalKey(Limit(50)).annotate({ description: "Maximum number of matches. Default 20." }),
})

const CodeSearchOutput = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      type: Schema.Literals(["symbol", "path", "content"]),
      path: Schema.String,
      score: Schema.Number,
      line: Schema.Number,
      endLine: Schema.Number,
      snippet: Schema.String,
      symbol: Schema.optionalKey(
        Schema.Struct({
          name: Schema.String,
          kind: SymbolKind,
          line: Schema.Number,
          signature: Schema.String,
        }),
      ),
      language: Schema.optionalKey(Schema.String),
    }),
  ),
  index: IndexInfo,
  scannedFiles: Schema.Number,
  truncated: Schema.Boolean,
})

const renderRefresh = (result: Wiki.RefreshResult) =>
  [
    `Wiki ${result.status}: ${result.pages} pages from ${result.files} files (${result.docs} docs, ${result.code} code, ${result.symbols} symbols).`,
    `Written: ${result.written}, removed: ${result.removed}, unchanged: ${result.unchanged}.`,
    result.truncated ? "Scan was truncated by the file limit; raise maxFiles to cover the rest." : "",
  ]
    .filter(Boolean)
    .join("\n")

const renderSearch = (query: string, result: Wiki.SearchResult) =>
  result.results.length === 0
    ? `No wiki pages matched "${query}".`
    : [
        `Wiki pages matching "${query}" (searched ${result.pagesSearched}):`,
        ...result.results.map((hit) => `- ${hit.path} [${hit.kind}] ${hit.title} (score ${hit.score})\n  ${hit.snippet}`),
        result.truncated ? "Results were truncated." : "",
      ]
        .filter(Boolean)
        .join("\n")

const renderCodeSearch = (result: CodeSearch.SearchResult) =>
  result.results.length === 0
    ? `No code matches found (index: ${result.index.state}).`
    : [
        `Code matches (${result.results.length}, index: ${result.index.state}):`,
        ...result.results.map((match) => {
          const symbol = match.symbol === undefined ? "" : ` ${match.symbol.kind} ${match.symbol.name}`
          return `- ${match.path}:${match.line} [${match.type}${symbol}]\n  ${match.snippet}`
        }),
        result.truncated ? "Results were truncated." : "",
      ]
        .filter(Boolean)
        .join("\n")

const WIKI_USAGE = "Usage: /wiki [refresh|status|search <query>]"

export const Plugin = define({
  id: "opencode.wiki",
  effect: Effect.fn("WikiPlugin")(function* (ctx) {
    const wiki = yield* Wiki.Service
    const librarian = yield* Librarian.Service
    const codeSearch = yield* CodeSearch.Service
    const permission = yield* Permission.Service

    const wikiFailure = (action: string) => (error: Wiki.Error) => failure(`Unable to ${action} wiki`, error)
    const codeFailure = (error: CodeSearch.Error) => failure("Code search failed", error)
    const librarianFailure = (error: Librarian.Error) => failure("Librarian failed", error)

    const assert = (action: string, resources: ReadonlyArray<string>, context: Parameters<typeof Permission.invocation>[0]) =>
      action === "read"
        ? Effect.void
        : permission.assert({ action, resources, ...Permission.invocation(context) }).pipe(
            Effect.mapError((error) => new ToolFailure({ message: `Permission denied: ${action}`, error })),
          )

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "wiki_refresh",
          options: { codemode: false, permission: "edit" },
          description:
            "Rebuild or incrementally update the workspace live wiki in the project wiki directory from docs and code symbols. Returns what was written, removed and left unchanged.",
          input: RefreshInput,
          output: RefreshOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* assert("edit", [projectDirectory + "/wiki"], context)
              const result = yield* wiki.refresh(input).pipe(Effect.mapError(wikiFailure("refresh")))
              return { output: result, content: renderRefresh(result), metadata: { status: result.status } }
            }),
        })
        editor.add({
          name: "wiki_search",
          options: { codemode: false },
          description:
            "Search the workspace wiki pages by keyword. Returns ranked page paths, titles and snippets to read with wiki_read.",
          input: SearchInput,
          output: SearchOutput,
          execute: (input) =>
            Effect.gen(function* () {
              const result = yield* wiki.search(input).pipe(Effect.mapError(wikiFailure("search")))
              return {
                output: result,
                content: renderSearch(input.query, result),
                metadata: { pagesSearched: result.pagesSearched },
              }
            }),
        })
        editor.add({
          name: "wiki_read",
          options: { codemode: false },
          description: "Read one page of the workspace wiki by its wiki page path.",
          input: ReadInput,
          output: ReadOutput,
          execute: (input) =>
            Effect.gen(function* () {
              const result = yield* wiki.read(input).pipe(Effect.mapError(wikiFailure("read")))
              return {
                output: result,
                content: result.content,
                metadata: { path: result.path, truncated: result.truncated },
              }
            }),
        })
        editor.add({
          name: "librarian",
          options: { codemode: false },
          description:
            "Research a workspace question: refreshes the wiki as needed, searches wiki pages and code symbols/content, and returns ranked citations with file paths and line numbers. Use it to gather evidence for answers about the codebase; cite the returned paths and lines.",
          input: ResearchInput,
          output: ResearchOutput,
          execute: (input) =>
            Effect.gen(function* () {
              const result = yield* librarian.research(input).pipe(Effect.mapError(librarianFailure))
              return {
                output: result,
                content: result.answerContext,
                metadata: { citations: result.citations.length, summary: result.summary },
              }
            }),
        })
        editor.add({
          name: "code_search",
          options: { codemode: false },
          description:
            "Lexical code search across symbols, file paths and contents with filters and ranked output. Falls back to scanning the workspace when the stored code index is missing or stale.",
          input: CodeSearchInput,
          output: CodeSearchOutput,
          execute: (input) =>
            Effect.gen(function* () {
              const result = yield* codeSearch.search(input).pipe(Effect.mapError(codeFailure))
              return {
                output: result,
                content: renderCodeSearch(result),
                metadata: { index: result.index.state, scannedFiles: result.scannedFiles },
              }
            }),
        })
      })
      .pipe(Effect.orDie)

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "wiki",
        description: "refresh, inspect or search the workspace live wiki [refresh|status|search <query>]",
        execute: (input) =>
          Effect.gen(function* () {
            const text = input.prompt.text.trim()
            const space = text.indexOf(" ")
            const word = (space === -1 ? text : text.slice(0, space)).toLowerCase()
            const rest = space === -1 ? "" : text.slice(space + 1).trim()
            let notice: string
            if (word === "status") {
              const status = yield* wiki.status()
              notice = !status.exists
                ? "No wiki yet. Run /wiki refresh to build it."
                : status.corrupt
                  ? `Wiki manifest at ${status.directory} is unreadable; run /wiki refresh to rebuild it.`
                  : `Wiki at ${status.directory}: ${status.pages} pages from ${status.files} files.`
            } else if (word === "search") {
              if (rest === "") return yield* Effect.fail(new Error(WIKI_USAGE))
              const result = yield* wiki.search({ query: rest }).pipe(Effect.mapError(wikiFailure("search")))
              notice = renderSearch(rest, result)
            } else if (word === "" || word === "refresh") {
              const result = yield* wiki.refresh(word === "refresh" && rest === "force" ? { force: true } : {}).pipe(
                Effect.mapError(wikiFailure("refresh")),
              )
              notice = renderRefresh(result)
            } else {
              return yield* Effect.fail(new Error(WIKI_USAGE))
            }
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              text: notice,
              description: "Wiki",
              metadata: { source: "wiki" },
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
