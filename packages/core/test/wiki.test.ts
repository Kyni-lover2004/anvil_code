import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { CodeSearch } from "@opencode/core/code-search"
import { Librarian } from "@opencode/core/librarian"
import { Wiki } from "@opencode/core/wiki"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Wiki.node, Librarian.node, CodeSearch.node, Database.node, Environment.node, Location.node]),
    [Location.node.replace(tempLocationLayer)],
  ),
)

const utf8 = (value: string) => new TextEncoder().encode(value)

const seed = Effect.fnUntraced(function* () {
  const environment = yield* Environment.Service
  const location = yield* Location.Service
  const root = location.directory
  yield* environment.files.write(
    `${root}/README.md`,
    utf8("# Billing Service\n\nThe billing service charges invoices through the payment gateway.\n"),
  )
  yield* environment.files.write(
    `${root}/src/auth.ts`,
    utf8("export function login(user: string) {\n  return sessionToken(user)\n}\n\nexport function logout() {}\n"),
  )
  yield* environment.files.write(
    `${root}/src/billing.ts`,
    utf8("export function chargeInvoice(cents: number) {\n  return charge(cents)\n}\n"),
  )
  yield* environment.files.mkdir(`${root}/node_modules`).pipe(Effect.ignore)
  yield* environment.files.write(`${root}/node_modules/ignored.ts`, utf8("export const ignored = 1\n"))
  yield* environment.files.mkdir(`${root}/.git`).pipe(Effect.ignore)
  yield* environment.files.write(`${root}/.git/config.ts`, utf8("export const secret = 1\n"))
  yield* environment.files.mkdir(`${root}/.opencode`).pipe(Effect.ignore)
  yield* environment.files.write(`${root}/.opencode/cache.ts`, utf8("export const cache = 1\n"))
})

describe("live wiki", () => {
  it.effect("builds pages from docs and code, ignores excluded directories and stays incremental", () =>
    Effect.gen(function* () {
      yield* seed()
      const wiki = yield* Wiki.Service
      const environment = yield* Environment.Service
      const location = yield* Location.Service

      const first = yield* wiki.refresh()
      expect(first.status).toBe("rebuilt")
      expect(first.files).toBe(3)
      expect(first.docs).toBe(1)
      expect(first.code).toBe(2)
      expect(first.pages).toBeGreaterThanOrEqual(5)

      const index = yield* wiki.read({ path: "index.md" })
      expect(index.content).toContain("docs/README.md")
      expect(index.content).not.toContain("ignored.ts")
      expect(index.content).not.toContain("README.md.md")
      const doc = yield* wiki.read({ path: "docs/README.md" })
      expect(doc.content).toContain("Billing Service")

      const symbols = yield* wiki.read({ path: "symbols.md" })
      expect(symbols.content).toContain("login")
      expect(symbols.content).toContain("chargeInvoice")

      const second = yield* wiki.refresh()
      expect(second.status).toBe("unchanged")
      expect(second.written).toBe(0)

      yield* environment.files.write(
        `${location.directory}/src/auth.ts`,
        utf8("export function login(user: string) {\n  return sessionToken(user)\n}\n\nexport function rotateSession() {}\n"),
      )
      const third = yield* wiki.refresh()
      expect(third.status).toBe("updated")
      expect(third.written).toBeGreaterThanOrEqual(1)
      expect(third.written).toBeLessThan(third.pages)

      const codePage = yield* wiki.read({ path: "code/src/auth.ts.md" })
      expect(codePage.content).toContain("rotateSession")

      yield* environment.files.remove(`${location.directory}/src/billing.ts`)
      const fourth = yield* wiki.refresh()
      expect(fourth.removed).toBe(1)
      const missing = yield* wiki.read({ path: "code/src/billing.ts.md" }).pipe(Effect.exit)
      expect(missing._tag).toBe("Failure")
    }),
  )

  it.effect("searches ranked pages and rejects unsafe page paths", () =>
    Effect.gen(function* () {
      yield* seed()
      const wiki = yield* Wiki.Service
      yield* wiki.refresh()

      const results = yield* wiki.search({ query: "charge invoices payment gateway" })
      expect(results.results.length).toBeGreaterThan(0)
      expect(results.results[0]?.path).toBe("docs/README.md")
      expect(results.results[0]?.snippet.toLowerCase()).toContain("billing")

      const traversal = yield* wiki.read({ path: "../secret.md" }).pipe(Effect.exit)
      expect(traversal._tag).toBe("Failure")
      const outside = yield* wiki.read({ path: "manifest.json" }).pipe(Effect.exit)
      expect(outside._tag).toBe("Failure")

      const status = yield* wiki.status()
      expect(status.exists).toBe(true)
      expect(status.corrupt).toBe(false)
    }),
  )
})

describe("librarian and code search", () => {
  it.effect("researches a question with wiki and code citations", () =>
    Effect.gen(function* () {
      yield* seed()
      const librarian = yield* Librarian.Service
      const result = yield* librarian.research({ question: "How is an invoice charged?", refresh: true })
      expect(result.wiki.status).toBe("refreshed")
      expect(result.citations.length).toBeGreaterThan(0)
      expect(result.answerContext).toContain("Citations")
      expect(result.citations.some((citation) => citation.path === "src/billing.ts")).toBe(true)
      expect(result.citations.every((citation) => citation.id >= 1)).toBe(true)
      expect(result.summary).toContain("citation")
    }),
  )

  it.effect("code_search ranks symbols, paths and contents and reports index state", () =>
    Effect.gen(function* () {
      yield* seed()
      const search = yield* CodeSearch.Service

      const bySymbol = yield* search.search({ symbol: "chargeInvoice" })
      expect(bySymbol.results[0]).toMatchObject({
        type: "symbol",
        path: "src/billing.ts",
        line: 1,
      })
      expect(bySymbol.results[0]?.symbol?.name).toBe("chargeInvoice")

      const scoped = yield* search.search({ query: "session", extension: "ts", path: "src" })
      expect(scoped.results.length).toBeGreaterThan(0)
      expect(scoped.results.every((match) => match.path.startsWith("src/"))).toBe(true)

      const byPath = yield* search.search({ query: "billing" })
      expect(byPath.results.some((match) => match.type === "path" && match.path === "src/billing.ts")).toBe(true)

      const byKind = yield* search.search({ kind: "function", query: "logout" })
      expect(byKind.results.some((match) => match.symbol?.name === "logout")).toBe(true)

      const restricted = yield* search.search({ query: "login", path: "src/billing.ts" })
      expect(restricted.results.every((match) => match.path === "src/billing.ts")).toBe(true)

      const missingIndex = yield* search.search({ query: "login" })
      expect(["missing", "stale", "fresh"]).toContain(missingIndex.index.state)
    }),
  )
})
