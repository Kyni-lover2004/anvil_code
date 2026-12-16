export * as Wiki from "./wiki.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { randomUUID } from "node:crypto"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import { Environment } from "./environment/index.js"
import { Location } from "./location.js"
import { scanWorkspace, ScanError } from "./wiki/scan.js"
import {
  buildManifest,
  buildPages,
  decodeManifest,
  isSafePagePath,
  LIMITS,
  rankPages,
  serializeManifest,
  truncateBytes,
  WIKI_DIRECTORY,
  type ManifestPage,
  type PageKind,
  type PageSearchHit,
} from "./wiki/store.js"

export class Error extends Schema.TaggedError<Error>()("Wiki.Error", {
  message: Schema.String,
  path: Schema.optionalKey(Schema.String),
}) {}

export interface RefreshInput {
  readonly force?: boolean
  readonly maxFiles?: number
}

export interface RefreshResult {
  readonly status: "rebuilt" | "updated" | "unchanged"
  readonly files: number
  readonly docs: number
  readonly code: number
  readonly symbols: number
  readonly pages: number
  readonly written: number
  readonly removed: number
  readonly unchanged: number
  readonly truncated: boolean
  readonly directory: string
}

export interface ReadInput {
  readonly path: string
  readonly maxBytes?: number
}

export interface ReadResult {
  readonly path: string
  readonly kind: PageKind
  readonly title: string
  readonly source?: string
  readonly bytes: number
  readonly content: string
  readonly truncated: boolean
}

export interface SearchInput {
  readonly query: string
  readonly limit?: number
  readonly kind?: PageKind
  readonly path?: string
}

export interface SearchResult {
  readonly results: readonly PageSearchHit[]
  readonly pagesSearched: number
  readonly truncated: boolean
}

export interface StatusResult {
  readonly exists: boolean
  readonly corrupt: boolean
  readonly directory: string
  readonly files: number
  readonly pages: number
}

export interface Interface {
  readonly refresh: (input?: RefreshInput) => Effect.Effect<RefreshResult, Error>
  readonly read: (input: ReadInput) => Effect.Effect<ReadResult, Error>
  readonly search: (input: SearchInput) => Effect.Effect<SearchResult, Error>
  readonly status: () => Effect.Effect<StatusResult>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Wiki") {}

const MANIFEST_FILE = "manifest.json"
const UTF8 = new TextEncoder()
const UTF8_DECODE = new TextDecoder("utf-8", { fatal: false })
const MAX_REFRESH_FILES = 5_000
const DEFAULT_REFRESH_FILES = 1_200
const locks = new Map<string, Semaphore.Semaphore>()

const lockFor = (key: string) => {
  const existing = locks.get(key)
  if (existing) return existing
  const created = Semaphore.makeUnsafe(1)
  locks.set(key, created)
  return created
}

const messageOf = (error: unknown) =>
  error instanceof globalThis.Error ? error.message : String(error)

export const node = makeLocationNode({
  service: Service,
  layer: Layer.effect(
    Service,
    Effect.gen(function* () {
      const environment = yield* Environment.Service
      const location = yield* Location.Service
      const files = environment.files
      const paths = environment.path
      const root = paths.join(location.directory, ...WIKI_DIRECTORY.split("/"))
      const lock = lockFor(root)

      const abs = (relative: string) => paths.join(root, ...relative.split("/"))

      const error = (message: string, path?: string) =>
        new Error({ message, ...(path === undefined ? {} : { path }) })

      const relativeError = (failed: unknown, action: string, path: string) => {
        if (failed instanceof ScanError) return error(failed.message, failed.path)
        if (failed && typeof failed === "object" && "_tag" in failed) {
          const tag = String(failed._tag)
          const cause = "cause" in failed ? messageOf((failed as { cause?: unknown }).cause) : ""
          return error(`Unable to ${action} ${path}: ${tag}${cause ? ` (${cause})` : ""}`, path)
        }
        return error(`Unable to ${action} ${path}: ${messageOf(failed)}`, path)
      }

      const readRange = (relative: string, length: number) =>
        files.read(abs(relative), { offset: 0, length }).pipe(
          Effect.map((result) => result.bytes),
          Effect.catch(() => Effect.succeed(undefined)),
        )

      const readText = (relative: string, maxBytes: number) =>
        readRange(relative, maxBytes + 1).pipe(
          Effect.map((bytes) => {
            if (!bytes || bytes.length > maxBytes) return undefined
            return UTF8_DECODE.decode(bytes)
          }),
        )

      const readManifestRaw = Effect.fnUntraced(function* () {
        const bytes = yield* readRange(MANIFEST_FILE, LIMITS.maxManifestBytes + 1)
        if (!bytes) return { exists: false as const, raw: undefined, manifest: undefined }
        if (bytes.length > LIMITS.maxManifestBytes) return { exists: true as const, raw: undefined, manifest: undefined }
        const raw = UTF8_DECODE.decode(bytes)
        return { exists: true as const, raw, manifest: decodeManifest(raw) }
      })

      const writeAtomic = Effect.fnUntraced(function* (relative: string, content: string) {
        const target = abs(relative)
        const temporary = `${target}.${randomUUID()}.tmp`
        yield* files.write(temporary, UTF8.encode(content)).pipe(
          Effect.andThen(files.move(temporary, target)),
          Effect.ensuring(files.remove(temporary).pipe(Effect.ignore)),
          Effect.mapError((failed) => relativeError(failed, "write", relative)),
        )
      })

      const removePath = (relative: string) => files.remove(abs(relative)).pipe(Effect.ignore)

      const requireManifest = Effect.fnUntraced(function* () {
        const current = yield* readManifestRaw()
        if (!current.exists) return yield* Effect.fail(error("Wiki has not been built yet. Run wiki_refresh first."))
        if (!current.manifest) return yield* Effect.fail(error("Wiki manifest is corrupt. Run wiki_refresh to rebuild it."))
        return current.manifest
      })

      const refresh = Effect.fn("Wiki.refresh")(function* (input?: RefreshInput) {
        const force = input?.force === true
        const maxFiles = Math.max(
          1,
          Math.min(MAX_REFRESH_FILES, Math.floor(input?.maxFiles ?? DEFAULT_REFRESH_FILES)),
        )
        const result = yield* lock.withPermit(
          Effect.gen(function* () {
            const scan = yield* scanWorkspace(environment, location.directory, { maxFiles }).pipe(
              Effect.mapError((failed) => relativeError(failed, "scan", ".")),
            )
            const pages = buildPages(scan)
            const previous = yield* readManifestRaw()
            const validPrevious = previous.manifest
            const rebuild = force || !validPrevious
            if (rebuild) {
              yield* removePath("docs")
              yield* removePath("code")
              if (!validPrevious) yield* removePath(MANIFEST_FILE)
            }

            let written = 0
            let unchanged = 0
            for (const page of pages) {
              const shouldWrite = yield* (() => {
                if (rebuild) return Effect.succeed(true)
                if (page.kind === "index" || page.kind === "symbols") {
                  return readText(page.path, LIMITS.maxPageBytes).pipe(
                    Effect.map((existing) => existing !== page.content),
                  )
                }
                const old = page.source === undefined ? undefined : validPrevious.files[page.source]
                const sourceUnchanged =
                  old !== undefined && old.hash === page.hash && old.page === page.path
                if (sourceUnchanged) {
                  return files.stat(abs(page.path)).pipe(
                    Effect.map((info) => info.type !== "file" || info.size !== page.bytes),
                    Effect.catch(() => Effect.succeed(true)),
                  )
                }
                return Effect.succeed(true)
              })()
              if (shouldWrite) {
                yield* writeAtomic(page.path, page.content)
                written++
              } else unchanged++
            }

            const manifest = buildManifest(scan.files, pages)
            const serialized = serializeManifest(manifest)
            const manifestChanged = rebuild || previous.raw !== serialized
            if (manifestChanged) yield* writeAtomic(MANIFEST_FILE, serialized)

            const newPaths = new Set(pages.map((page) => page.path))
            const stale = (validPrevious?.pages ?? []).filter((page) => !newPaths.has(page.path))
            let removed = 0
            if (!rebuild) {
              for (const page of stale) {
                if (!isSafePagePath(page.path)) continue
                yield* removePath(page.path)
                removed++
              }
            } else removed = stale.length

            const symbols = scan.files.reduce((total, file) => total + file.symbols.length, 0)
            const docs = scan.files.filter((file) => file.kind === "doc").length
            const status = rebuild ? "rebuilt" : written > 0 || removed > 0 || manifestChanged ? "updated" : "unchanged"
            return {
              status,
              files: scan.files.length,
              docs,
              code: scan.files.length - docs,
              symbols,
              pages: pages.length,
              written,
              removed,
              unchanged: pages.length - written,
              truncated: scan.truncated,
              directory: WIKI_DIRECTORY,
            } satisfies RefreshResult
          }),
        )
        return result
      })

      const read = Effect.fn("Wiki.read")(function* (input: ReadInput) {
        if (!isSafePagePath(input.path)) {
          return yield* Effect.fail(error(`Unsafe or invalid wiki page path: ${input.path}`, input.path))
        }
        const manifest = yield* requireManifest()
        const page = manifest.pages.find((item) => item.path === input.path)
        if (!page) return yield* Effect.fail(error(`Wiki page not found: ${input.path}`, input.path))
        const limit = Math.max(
          1,
          Math.min(LIMITS.maxPageBytes, Math.floor(input.maxBytes ?? LIMITS.maxPageBytes)),
        )
        const bytes = yield* readRange(input.path, limit + 1)
        if (!bytes) {
          return yield* Effect.fail(
            error(`Wiki page is missing on disk: ${input.path}. Run wiki_refresh to rebuild it.`, input.path),
          )
        }
        const truncated = bytes.length > limit
        const content = truncated ? truncateBytes(UTF8_DECODE.decode(bytes), limit) : UTF8_DECODE.decode(bytes)
        return {
          path: page.path,
          kind: page.kind,
          title: page.title,
          ...(page.source === undefined ? {} : { source: page.source }),
          bytes: Buffer.byteLength(content, "utf8"),
          content,
          truncated,
        } satisfies ReadResult
      })

      const search = Effect.fn("Wiki.search")(function* (input: SearchInput) {
        const query = input.query.trim()
        if (!query) return yield* Effect.fail(error("Wiki search query must not be empty"))
        const manifest = yield* requireManifest()
        const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)))
        const prefix = input.path?.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
        const selected = manifest.pages
          .filter((page) => (input.kind === undefined || page.kind === input.kind) &&
            (prefix === undefined || prefix === "" || page.path === prefix || page.path.startsWith(prefix + "/") ||
              (page.source !== undefined && (page.source === prefix || page.source.startsWith(prefix + "/")))))
          .slice(0, LIMITS.maxSearchPages)
        const documents: { page: ManifestPage; content: string }[] = []
        let readBytes = 0
        let truncated = manifest.pages.length > LIMITS.maxSearchPages
        let pagesSearched = 0
        for (const page of selected) {
          if (readBytes + page.bytes > LIMITS.maxSearchReadBytes) {
            truncated = true
            break
          }
          const bytes = yield* readRange(page.path, LIMITS.maxPageBytes + 1)
          pagesSearched++
          if (!bytes) continue
          const content = bytes.length > LIMITS.maxPageBytes
            ? truncateBytes(UTF8_DECODE.decode(bytes), LIMITS.maxPageBytes)
            : UTF8_DECODE.decode(bytes)
          readBytes += Buffer.byteLength(content, "utf8")
          documents.push({ page, content })
        }
        const results = rankPages(query, documents, limit)
        return { results, pagesSearched, truncated } satisfies SearchResult
      })

      const status = Effect.fn("Wiki.status")(function* () {
        const current = yield* readManifestRaw()
        return {
          exists: current.exists,
          corrupt: current.exists && !current.manifest,
          directory: WIKI_DIRECTORY,
          files: current.manifest ? Object.keys(current.manifest.files).length : 0,
          pages: current.manifest ? current.manifest.pages.length : 0,
        } satisfies StatusResult
      })

      return Service.of({ refresh, read, search, status })
    }),
  ),
  deps: [Environment.node, Location.node],
})
