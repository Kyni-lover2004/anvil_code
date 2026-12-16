export * as CodeIndex from "./code-index.js"

import { createHash } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { Clock, Context, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Database } from "./database/database.js"
import { Environment } from "./environment/index.js"
import { Generate } from "./generate.js"
import { Location } from "./location.js"
import { Model as ModelSchema } from "@opencode/schema/model"
import { CodeIndexChunk } from "./code-index/chunk.js"
import { CodeIndexChunkTable, CodeIndexFileTable } from "./code-index/sql.js"

export class Error extends Schema.TaggedError<Error>()("CodeIndex.Error", {
  message: Schema.String,
}) {}

export interface IndexInput {
  readonly model: ModelSchema.Ref
  readonly force?: boolean
  readonly maxFiles?: number
}

export interface IndexResult {
  readonly indexedFiles: number
  readonly skippedFiles: number
  readonly removedFiles: number
  readonly chunks: number
  readonly model: string
}

export interface SearchInput {
  readonly model: ModelSchema.Ref
  readonly query: string
  readonly limit?: number
  readonly path?: string
}

export interface SearchMatch {
  readonly path: string
  readonly startLine: number
  readonly endLine: number
  readonly score: number
  readonly text: string
}

export interface Interface {
  readonly index: (input: IndexInput) => Effect.Effect<IndexResult, Error>
  readonly search: (input: SearchInput) => Effect.Effect<readonly SearchMatch[], Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CodeIndex") {}

const MAX_FILE_BYTES = 512 * 1024
const MAX_DEPTH = 14
const EMBED_BATCH = 64
const SEARCH_CANDIDATES = 20_000

const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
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

const EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "md", "mdx", "txt",
  "py", "pyi", "rb", "go", "rs", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "cxx", "hpp",
  "cs", "fs", "php", "sh", "bash", "zsh", "fish", "sql", "html", "htm", "css", "scss", "sass",
  "less", "vue", "svelte", "astro", "toml", "yaml", "yml", "lua", "ex", "exs", "erl", "hs",
  "scala", "dart", "zig", "nim", "proto", "graphql", "gql", "tf", "hcl", "cmake", "gradle",
])

const refOf = (model: ModelSchema.Ref) => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`

const hashOf = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")

const acceptFile = (name: string) => {
  if (name === "Dockerfile" || name === "Makefile" || name === "Justfile") return true
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return false
  return EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
}

const isText = (bytes: Uint8Array) => {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096))
  for (const byte of sample) if (byte === 0) return false
  return true
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const environment = yield* Environment.Service
    const generate = yield* Generate.Service
    const location = yield* Location.Service

    const embed = (model: ModelSchema.Ref, values: readonly string[], inputType: "query" | "document") =>
      Effect.forEach(
        Array.from({ length: Math.ceil(values.length / EMBED_BATCH) }, (_, i) => values.slice(i * EMBED_BATCH, (i + 1) * EMBED_BATCH)),
        (batch) =>
          generate.embedding({ model, values: batch, inputType }).pipe(
            Effect.map((result) => result.embeddings as number[][]),
            Effect.mapError((error) => new Error({ message: error.message })),
          ),
        { concurrency: 2 },
      ).pipe(Effect.map((vectors) => vectors.flat()))

    const index = Effect.fn("CodeIndex.index")(function* (input: IndexInput) {
      const model = refOf(input.model)
      const maxFiles = input.maxFiles ?? 1000
      const files = environment.files
      const root = location.directory
      const known = new Map(
        (yield* db
          .select({ path: CodeIndexFileTable.path, hash: CodeIndexFileTable.hash, model: CodeIndexFileTable.model })
          .from(CodeIndexFileTable)
          .where(eq(CodeIndexFileTable.project_id, location.project.id))
          .all()
          .pipe(Effect.orDie)).map((row) => [row.path, row]),
      )
      const seen = new Set<string>()
      let indexedFiles = 0
      let skippedFiles = 0
      let chunks = 0
      let listed = 0

      const walk = (directory: string, relative: string, depth: number): Effect.Effect<void, Error> =>
        Effect.gen(function* () {
          if (depth > MAX_DEPTH || listed >= maxFiles) return
          const entries = yield* files.list(directory).pipe(
            Effect.mapError((error) => new Error({ message: `Unable to list ${relative || "."}: ${error._tag}` })),
          )
          for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
            if (listed >= maxFiles) break
            if (entry.type === "symlink" || entry.type === "other") continue
            const childRelative = relative ? `${relative}/${entry.name}` : entry.name
            const childPath = `${directory}/${entry.name}`
            if (entry.type === "directory") {
              if (IGNORED_DIRECTORIES.has(entry.name)) continue
              yield* walk(childPath, childRelative, depth + 1)
              continue
            }
            if (entry.type !== "file" || !acceptFile(entry.name)) continue
            listed++
            const info = yield* files.stat(childPath).pipe(Effect.catch(() => Effect.succeed(undefined)))
            if (!info || info.size > MAX_FILE_BYTES || info.size === 0) {
              skippedFiles++
              continue
            }
            const read = yield* files.read(childPath).pipe(Effect.catch(() => Effect.succeed(undefined)))
            if (!read || !isText(read.bytes)) {
              skippedFiles++
              continue
            }
            const text = new TextDecoder().decode(read.bytes)
            const hash = hashOf(read.bytes)
            const previous = known.get(childRelative)
            if (!input.force && previous && previous.hash === hash && previous.model === model) {
              seen.add(childRelative)
              skippedFiles++
              continue
            }
            const pieces = CodeIndexChunk.chunk(text).slice(0, 250)
            if (pieces.length === 0) {
              skippedFiles++
              continue
            }
            const vectors = yield* embed(
              input.model,
              pieces.map((piece) => `File: ${childRelative}\n${piece.text}`),
              "document",
            )
            if (vectors.length !== pieces.length)
              return yield* new Error({ message: `Embedding model returned ${vectors.length} vectors for ${pieces.length} chunks` })
            const now = yield* Clock.currentTimeMillis
            yield* db
              .delete(CodeIndexChunkTable)
              .where(
                and(
                  eq(CodeIndexChunkTable.project_id, location.project.id),
                  eq(CodeIndexChunkTable.path, childRelative),
                ),
              )
              .run()
              .pipe(Effect.orDie)
            yield* db
              .insert(CodeIndexChunkTable)
              .values(
                pieces.map((piece, index) => ({
                  project_id: location.project.id,
                  path: childRelative,
                  chunk_index: piece.index,
                  start_line: piece.startLine,
                  end_line: piece.endLine,
                  hash: hashOf(piece.text),
                  text: piece.text,
                  embedding: CodeIndexChunk.encode(vectors[index]!),
                  dimensions: vectors[index]!.length,
                  model,
                  time_created: now,
                  time_updated: now,
                })),
              )
              .run()
              .pipe(Effect.orDie)
            yield* db
              .insert(CodeIndexFileTable)
              .values({
                project_id: location.project.id,
                path: childRelative,
                hash,
                model,
                chunk_count: pieces.length,
                time_created: now,
                time_updated: now,
              })
              .onConflictDoUpdate({
                target: [CodeIndexFileTable.project_id, CodeIndexFileTable.path],
                set: { hash, model, chunk_count: pieces.length, time_updated: now },
              })
              .run()
              .pipe(Effect.orDie)
            seen.add(childRelative)
            indexedFiles++
            chunks += pieces.length
          }
        })
      yield* walk(root, "", 0)
      // Files that disappeared since the last run are removed so search never returns deleted code.
      const stale = [...known.keys()].filter((path) => !seen.has(path))
      for (const path of stale) {
        yield* db
          .delete(CodeIndexChunkTable)
          .where(and(eq(CodeIndexChunkTable.project_id, location.project.id), eq(CodeIndexChunkTable.path, path)))
          .run()
          .pipe(Effect.orDie)
        yield* db
          .delete(CodeIndexFileTable)
          .where(and(eq(CodeIndexFileTable.project_id, location.project.id), eq(CodeIndexFileTable.path, path)))
          .run()
          .pipe(Effect.orDie)
      }
      return { indexedFiles, skippedFiles, removedFiles: stale.length, chunks, model } satisfies IndexResult
    })

    const search = Effect.fn("CodeIndex.search")(function* (input: SearchInput) {
      const model = refOf(input.model)
      const query = input.query.trim()
      if (!query) return []
      const [vector] = yield* embed(input.model, [`Query: ${query}`], "query")
      if (!vector) return []
      const rows = yield* db
        .select({
          path: CodeIndexChunkTable.path,
          startLine: CodeIndexChunkTable.start_line,
          endLine: CodeIndexChunkTable.end_line,
          text: CodeIndexChunkTable.text,
          embedding: CodeIndexChunkTable.embedding,
        })
        .from(CodeIndexChunkTable)
        .where(and(eq(CodeIndexChunkTable.project_id, location.project.id), eq(CodeIndexChunkTable.model, model)))
        .limit(SEARCH_CANDIDATES)
        .all()
        .pipe(Effect.orDie)
      const prefix = input.path?.replaceAll("\\", "/").replace(/^\.\//, "")
      const matches = rows
        .filter((row) => !prefix || row.path === prefix || row.path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`))
        .map((row) => ({
          path: row.path,
          startLine: row.startLine,
          endLine: row.endLine,
          score: CodeIndexChunk.cosine(vector, CodeIndexChunk.decode(row.embedding)),
          text: row.text,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(1, Math.min(input.limit ?? 10, 50)))
      return matches
    })

    return Service.of({ index, search })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Database.node, Environment.node, Generate.node, Location.node],
})
