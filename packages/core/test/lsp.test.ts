import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { Document, Info } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import type { FileAccess } from "@opencode/core/file-access"
import { Lsp } from "@opencode/core/lsp"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { hostEnvironmentLayer } from "./fixture/environment"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const server = path.join(import.meta.dir, "fixtures", "lsp", "server.ts")
const refusing = path.join(import.meta.dir, "fixtures", "lsp", "refuse.ts")

const lspDocuments = (lsp: NonNullable<Info["lsp"]>) => [
  new Document({ type: "document", info: new Info({ lsp }) }),
]

const it = testEffect(Layer.empty)

/** Runs the body with an Lsp service over the given config documents, rooted at `directory`. */
const provide =
  (directory: string, entries: readonly Document[]) =>
  <A, E, R>(body: Effect.Effect<A, E, R>) =>
    body.pipe(
      Effect.provide(
        Layer.merge(
          LayerNode.compile(Lsp.node, {
            replacements: [
              Config.node.replace(Config.testLayer([...entries])),
              Environment.node.replace(hostEnvironmentLayer),
              Location.node.replace(
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
                ),
              ),
            ],
          }),
          hostEnvironmentLayer,
        ),
      ),
    )

/** A report target rooted in the test's own environment. */
const target = (environment: Environment.Interface, file: string): FileAccess.Target => ({
  absolute: AbsolutePath.make(file),
  resource: path.basename(file),
  environment,
})

describe("Lsp", () => {
  it.live("reports the diagnostics a configured server publishes", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) => {
        const file = path.join(dir.path, "broken.ts")
        return Effect.gen(function* () {
          const lsp = yield* Lsp.Service
          const environment = yield* Environment.Service
          yield* Effect.promise(() => fs.writeFile(file, "const ERROR: string = 1\n"))
          expect(yield* lsp.report(target(environment, file))).toEqual([
            {
              line: 1,
              character: 1,
              severity: "error",
              message: "fixture error on line 1",
              source: "fixture-lsp",
            },
          ])
          // A second report goes through didChange and reflects the file's new text.
          yield* Effect.promise(() => fs.writeFile(file, "fine\nconst ERROR = 2\n"))
          expect(yield* lsp.report(target(environment, file))).toEqual([
            {
              line: 2,
              character: 1,
              severity: "error",
              message: "fixture error on line 2",
              source: "fixture-lsp",
            },
          ])
        }).pipe(
          provide(dir.path, lspDocuments({ fixture: { command: [process.execPath, server], extensions: ["ts"] } })),
        )
      }),
    ),
  )

  it.live("returns undefined when no configured server watches the file", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) => {
        const file = path.join(dir.path, "silent.rs")
        return Effect.gen(function* () {
          const lsp = yield* Lsp.Service
          const environment = yield* Environment.Service
          yield* Effect.promise(() => fs.writeFile(file, "fn ERROR() {}\n"))
          expect(yield* lsp.report(target(environment, file))).toBeUndefined()
        }).pipe(provide(dir.path, lspDocuments({ fixture: { command: [process.execPath, server], extensions: ["ts"] } })))
      }),
    ),
  )

  it.live("watches every file when an entry lists no extensions", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) => {
        const file = path.join(dir.path, "plain.py")
        return Effect.gen(function* () {
          const lsp = yield* Lsp.Service
          const environment = yield* Environment.Service
          yield* Effect.promise(() => fs.writeFile(file, "ERROR = 1\n"))
          expect(yield* lsp.report(target(environment, file))).toEqual([
            expect.objectContaining({ severity: "error", message: "fixture error on line 1" }),
          ])
        }).pipe(provide(dir.path, lspDocuments({ fixture: { command: [process.execPath, server] } })))
      }),
    ),
  )

  it.live("skips disabled servers", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) => {
        const file = path.join(dir.path, "broken.ts")
        return Effect.gen(function* () {
          const lsp = yield* Lsp.Service
          const environment = yield* Environment.Service
          yield* Effect.promise(() => fs.writeFile(file, "const ERROR = 1\n"))
          expect(
            yield* lsp.report(
              target(environment, file),
            ),
          ).toBeUndefined()
        }).pipe(
          provide(dir.path, lspDocuments({ fixture: { command: [process.execPath, server], extensions: ["ts"], disabled: true } })),
        )
      }),
    ),
  )

  it.live("returns undefined without lsp configuration", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) => {
        const file = path.join(dir.path, "broken.ts")
        return Effect.gen(function* () {
          const lsp = yield* Lsp.Service
          const environment = yield* Environment.Service
          yield* Effect.promise(() => fs.writeFile(file, "const ERROR = 1\n"))
          expect(yield* lsp.report(target(environment, file))).toBeUndefined()
        }).pipe(provide(dir.path, []))
      }),
    ),
  )

  it.live("treats a boolean lsp flag as no servers", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) => {
        const file = path.join(dir.path, "broken.ts")
        return Effect.gen(function* () {
          const lsp = yield* Lsp.Service
          const environment = yield* Environment.Service
          yield* Effect.promise(() => fs.writeFile(file, "const ERROR = 1\n"))
          expect(yield* lsp.report(target(environment, file))).toBeUndefined()
        }).pipe(provide(dir.path, lspDocuments(true)))
      }),
    ),
  )

  it.live("treats a server that cannot start as absent", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) => {
        const file = path.join(dir.path, "broken.ts")
        return Effect.gen(function* () {
          const lsp = yield* Lsp.Service
          const environment = yield* Environment.Service
          yield* Effect.promise(() => fs.writeFile(file, "const ERROR = 1\n"))
          expect(yield* lsp.report(target(environment, file))).toBeUndefined()
        }).pipe(
          provide(dir.path, lspDocuments({ fixture: { command: [process.execPath, refusing], extensions: ["ts"] } })),
        )
      }),
    ),
  )
})
