export * as MarketplaceCatalog from "./catalog.js"

import path from "path"
import { Effect } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Marketplace } from "@opencode/schema/marketplace"
import { CatalogError, InvalidBundleError, OperationError } from "./errors.js"
import * as Validation from "./validation.js"

export interface CatalogData {
  readonly catalog: Marketplace.Catalog
  readonly bundles: ReadonlyMap<string, Validation.ResolvedBundle>
}

const loopback = (hostname: string) =>
  hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1"

function parseSource(source: string, global: Global.Interface, location: { readonly directory: string }) {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(source)
  if (scheme) {
    const protocol = scheme[1]!.toLowerCase()
    if (protocol !== "http" && protocol !== "https") {
      return { type: "error" as const, message: `Unsupported catalog URL scheme: ${protocol}` }
    }
    let url: URL
    try {
      url = new URL(source)
    } catch {
      return { type: "error" as const, message: "Invalid catalog URL" }
    }
    if (url.username || url.password) return { type: "error" as const, message: "Catalog URL must not contain credentials" }
    if (url.hash) return { type: "error" as const, message: "Catalog URL must not contain a fragment" }
    if (url.protocol === "http:" && !loopback(url.hostname)) {
      return { type: "error" as const, message: "Catalog URL must use HTTPS (HTTP is allowed for loopback only)" }
    }
    return { type: "remote" as const, url: url.href }
  }
  const expanded = source.startsWith("~/") ? path.join(global.home, source.slice(2)) : source
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(location.directory, expanded)
  return { type: "local" as const, path: resolved }
}

function parseJson(text: string, label: string, source: string) {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new CatalogError({
      message: `Invalid JSON in ${label}: ${Validation.errorText(error)}`,
      source,
    })
  }
}

export function loadCatalog(input: {
  readonly source: string
  readonly fs: FSUtil.Interface
  readonly global: Global.Interface
  readonly location: { readonly directory: string }
  readonly http: HttpClient.HttpClient
}): Effect.Effect<CatalogData, CatalogError | InvalidBundleError | OperationError> {
  const { source, fs, global, location, http } = input
  return Effect.gen(function* () {
    const parsed = parseSource(source, global, location)
    if (parsed.type === "error") return yield* new CatalogError({ message: parsed.message, source })
    if (parsed.type === "remote") {
      const text = yield* fetchRemote(http, parsed.url)
      const raw = yield* Effect.try({
        try: () => parseJson(text, "remote catalog", source),
        catch: (error) =>
          error instanceof CatalogError ? error : new CatalogError({ message: Validation.errorText(error), source }),
      })
      return yield* catalogFromFile(fs, raw, undefined, source)
    }
    return yield* loadLocal(fs, parsed.path, source)
  })
}

function fetchRemote(http: HttpClient.HttpClient, url: string): Effect.Effect<string, CatalogError> {
  return Effect.gen(function* () {
    const client = HttpClient.filterStatusOk(http)
    const response = yield* client
      .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson))
      .pipe(Effect.mapError((error) => new CatalogError({ message: `Failed to fetch catalog: ${Validation.errorText(error)}`, source: url })))
    const body = yield* response.arrayBuffer.pipe(
      Effect.mapError((error) => new CatalogError({ message: `Failed to read catalog response: ${Validation.errorText(error)}`, source: url })),
    )
    if (body.byteLength > Validation.LIMITS.catalogBytes) {
      return yield* new CatalogError({ message: "Catalog response exceeds size limit", source: url })
    }
    return new TextDecoder().decode(body)
  })
}

function readText(
  fs: FSUtil.Interface,
  filepath: string,
  limit: number,
  label: string,
  source: string,
): Effect.Effect<string, CatalogError> {
  return fs.readFileString(filepath).pipe(
    Effect.mapError(() => new CatalogError({ message: `Unable to read ${label}: ${filepath}`, source })),
    Effect.flatMap((text) =>
      Buffer.byteLength(text, "utf8") > limit
        ? Effect.fail(new CatalogError({ message: `${label} exceeds size limit`, source }))
        : Effect.succeed(text),
    ),
  )
}

function loadLocal(fs: FSUtil.Interface, target: string, source: string) {
  return Effect.gen(function* () {
    const isFile = yield* fs.isFile(target)
    const isDir = yield* fs.isDir(target)
    if (!isFile && !isDir) {
      return yield* new CatalogError({ message: `Catalog source does not exist: ${target}`, source })
    }
    if (isFile) {
      const text = yield* readText(fs, target, Validation.LIMITS.catalogBytes, "catalog file", source)
      const raw = yield* Effect.try({
        try: () => parseJson(text, "catalog file", source),
        catch: (error) =>
          error instanceof CatalogError ? error : new CatalogError({ message: Validation.errorText(error), source }),
      })
      return yield* catalogFromFile(fs, raw, path.dirname(target), source, path.basename(target))
    }
    const catalogFile = yield* findCatalogFile(fs, target)
    if (catalogFile) {
      const text = yield* readText(fs, catalogFile, Validation.LIMITS.catalogBytes, "catalog file", source)
      const raw = yield* Effect.try({
        try: () => parseJson(text, "catalog file", source),
        catch: (error) =>
          error instanceof CatalogError ? error : new CatalogError({ message: Validation.errorText(error), source }),
      })
      return yield* catalogFromFile(fs, raw, target, source, path.basename(target))
    }
    if (yield* fs.isFile(path.join(target, "bundle.json"))) {
      const bundle = yield* loadBundleDirectory(fs, target, source)
      return yield* finishCatalog([bundle], source, path.basename(target))
    }
    const bundles = yield* scanBundleDirectories(fs, target, source, 0)
    if (bundles.length === 0) {
      return yield* new CatalogError({ message: `No bundles or catalog.json found in ${target}`, source })
    }
    return yield* finishCatalog(bundles, source, path.basename(target))
  })
}

function scanBundleDirectories(
  fs: FSUtil.Interface,
  directory: string,
  source: string,
  depth: number,
): Effect.Effect<Validation.ResolvedBundle[], CatalogError | InvalidBundleError | OperationError> {
  return Effect.gen(function* () {
    const entries = yield* fs.readDirectoryEntries(directory).pipe(
      Effect.mapError(() => new CatalogError({ message: `Unable to list catalog directory: ${directory}`, source })),
    )
    const bundles: Validation.ResolvedBundle[] = []
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.type !== "Directory") continue
      const child = path.join(directory, entry.name)
      if (yield* fs.isFile(path.join(child, "bundle.json"))) {
        bundles.push(yield* loadBundleDirectory(fs, child, source))
      } else if (entry.name === "bundles" && depth === 0) {
        bundles.push(...(yield* scanBundleDirectories(fs, child, source, depth + 1)))
      }
    }
    return bundles
  })
}

function findCatalogFile(fs: FSUtil.Interface, directory: string) {
  return Effect.gen(function* () {
    for (const name of ["catalog.json", "marketplace.json"]) {
      const candidate = path.join(directory, name)
      if (yield* fs.isFile(candidate)) return candidate
    }
    return undefined
  })
}

function loadBundleDirectory(fs: FSUtil.Interface, directory: string, source: string) {
  return Effect.gen(function* () {
    const text = yield* readText(fs, path.join(directory, "bundle.json"), Validation.LIMITS.manifestBytes, "bundle manifest", source)
    const raw = yield* Effect.try({
      try: () => parseJson(text, "bundle manifest", source),
      catch: (error) =>
        error instanceof CatalogError ? error : new CatalogError({ message: Validation.errorText(error), source }),
    })
    const manifest = yield* Validation.normalizeManifest(raw)
    return yield* Validation.resolveLocalBundle(fs, directory, manifest)
  })
}

function catalogFromFile(
  fs: FSUtil.Interface,
  raw: unknown,
  baseDir: string | undefined,
  source: string,
  name?: string,
) {
  return Effect.gen(function* () {
    const file = yield* Validation.parseCatalogFile(raw, source)
    const bundles: Validation.ResolvedBundle[] = []
    for (const entry of file.bundles) {
      if (entry.directory !== undefined && entry.files !== undefined) {
        return yield* new CatalogError({ message: `Bundle entry cannot set both directory and files`, source })
      }
      const manifest = yield* Validation.normalizeManifest(entry.manifest)
      if (entry.directory === undefined) {
        bundles.push(yield* Validation.resolveInlineBundle(manifest, entry.files))
        continue
      }
      if (baseDir === undefined) {
        return yield* new CatalogError({ message: "Remote catalogs cannot reference local bundle directories", source })
      }
      const relative = entry.directory.replace(/\/+$/, "")
      if (!Validation.isSafeRelativePath(relative)) {
        return yield* new CatalogError({ message: `Unsafe bundle directory path: ${entry.directory}`, source })
      }
      const directory = Validation.resolveContained(baseDir, relative)
      if (!directory) {
        return yield* new CatalogError({ message: `Bundle directory escapes catalog directory: ${entry.directory}`, source })
      }
      if (!(yield* fs.isDir(directory))) {
        return yield* new CatalogError({ message: `Bundle directory not found: ${entry.directory}`, source })
      }
      bundles.push(yield* Validation.resolveLocalBundle(fs, directory, manifest))
    }
    return yield* finishCatalog(bundles, source, name ?? file.name)
  })
}

function finishCatalog(
  bundles: ReadonlyArray<Validation.ResolvedBundle>,
  source: string,
  name?: string,
): Effect.Effect<CatalogData, CatalogError> {
  return Effect.gen(function* () {
    const map = new Map<string, Validation.ResolvedBundle>()
    for (const bundle of bundles) {
      if (map.has(bundle.manifest.id)) {
        return yield* new CatalogError({ message: `Duplicate bundle id in catalog: ${bundle.manifest.id}`, source })
      }
      map.set(bundle.manifest.id, bundle)
    }
    const summaries = [...map.values()].map(Validation.bundleSummary).toSorted((a, b) => a.id.localeCompare(b.id))
    return {
      catalog: {
        source,
        ...(name === undefined ? {} : { name }),
        bundles: summaries,
      },
      bundles: map,
    } satisfies CatalogData
  })
}
