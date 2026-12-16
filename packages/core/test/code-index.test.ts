import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { Generate } from "@opencode/core/generate"
import { Location } from "@opencode/core/location"
import { ProjectTable } from "@opencode/core/project/sql"
import { CodeIndex } from "@opencode/core/code-index"
import { CodeIndexChunk } from "@opencode/core/code-index/chunk"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"

const model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("embed") })

const vector = (text: string) => {
  const lower = text.toLowerCase()
  const auth = /auth|login|session|token|password/.test(lower) ? 1 : 0
  const billing = /billing|invoice|payment|charge|refund/.test(lower) ? 1 : 0
  return [auth, billing, 1]
}

const embeddingNode = makeLocationNode({
  service: Generate.Service,
  layer: Layer.succeed(
    Generate.Service,
    Generate.Service.of({
      text: () => Effect.die("unused"),
      speech: () => Effect.die("unused"),
      image: () => Effect.die("unused"),
      decisions: () => Effect.die("unused"),
      transcription: () => Effect.die("unused"),
      video: {
        start: () => Effect.die("unused"),
        status: () => Effect.die("unused"),
        result: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
      },
      embedding: (input) =>
        Effect.succeed({
          embeddings: input.values.map((value) => vector(typeof value === "string" ? value : "file")),
          usage: { inputTokens: 0, totalTokens: 0 },
          native: undefined as never,
        }),
    }),
  ),
  deps: [],
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([CodeIndex.node, Database.node, Environment.node, Location.node]),
    [Location.node.replace(tempLocationLayer), Generate.node.replace(embeddingNode)],
  ),
)

describe("CodeIndexChunk", () => {
  test("splits long files into overlapping line ranges and skips blank chunks", () => {
    const text = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n")
    const chunks = CodeIndexChunk.chunk(text, 80, 6000)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]).toMatchObject({ index: 0, startLine: 1, endLine: 80 })
    expect(chunks[1]!.startLine).toBe(73)
    expect(CodeIndexChunk.chunk("\n\n")).toEqual([])
    const decoded = CodeIndexChunk.decode(CodeIndexChunk.encode([1, 2, 3]))
    expect(Array.from(decoded)).toEqual([1, 2, 3])
    expect(CodeIndexChunk.cosine([1, 0], [1, 0])).toBeCloseTo(1)
  })
})

it.effect("indexes, skips unchanged files, removes deleted files, and ranks by similarity", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const code = yield* CodeIndex.Service

    yield* db
      .insert(ProjectTable)
      .values({ id: location.project.id, worktree: location.directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    yield* environment.files.write(
      `${location.directory}/auth.ts`,
      new TextEncoder().encode("export function login(user: string) { return sessionToken(user) }\n"),
    )
    yield* environment.files.write(
      `${location.directory}/billing.ts`,
      new TextEncoder().encode("export function chargeInvoice(cents: number) { return charge(cents) }\n"),
    )
    yield* environment.files.mkdir(`${location.directory}/node_modules`).pipe(Effect.ignore)
    yield* environment.files.write(
      `${location.directory}/node_modules/ignored.ts`,
      new TextEncoder().encode("export const ignored = 1\n"),
    )

    const first = yield* code.index({ model })
    expect(first).toMatchObject({ indexedFiles: 2, skippedFiles: 0, removedFiles: 0 })
    expect(first.chunks).toBeGreaterThanOrEqual(2)

    const second = yield* code.index({ model })
    expect(second).toMatchObject({ indexedFiles: 0, skippedFiles: 2, removedFiles: 0 })

    const results = yield* code.search({ model, query: "Where is authentication handled?", limit: 5 })
    expect(results[0]?.path).toBe("auth.ts")
    expect(results[0]?.text).toContain("login")
    expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? 0)

    const scoped = yield* code.search({ model, query: "payments", path: "billing.ts" })
    expect(scoped.every((match) => match.path === "billing.ts")).toBe(true)

    yield* environment.files.remove(`${location.directory}/billing.ts`)
    const third = yield* code.index({ model })
    expect(third.removedFiles).toBe(1)
    const after = yield* code.search({ model, query: "billing invoice" })
    expect(after.find((match) => match.path === "billing.ts")).toBeUndefined()
  }),
)
