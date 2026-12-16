export * as MarketplaceValidation from "./validation.js"

import path from "path"
import { createHash } from "node:crypto"
import { Effect, Result, SchemaIssue, SchemaParser } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Marketplace } from "@opencode/schema/marketplace"
import type { BundleManifest, SkillRef } from "@opencode/schema/marketplace"
import { CatalogError, InvalidBundleError, OperationError } from "./errors.js"

export const LIMITS = {
  manifestBytes: 512 * 1024,
  catalogBytes: 2 * 1024 * 1024,
  files: 200,
  fileBytes: 512 * 1024,
  totalBytes: 2 * 1024 * 1024,
  depth: 8,
  visitedEntries: 2000,
  commandLength: 8192,
} as const

export const SafeNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const BundleIDPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const VersionPattern = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/

export const isSafeName = (value: string) => SafeNamePattern.test(value)
export const isSafeBundleID = (value: string) => BundleIDPattern.test(value)

export function isSafeRelativePath(value: string) {
  if (value.length === 0 || value.length > 512) return false
  if (value.includes("\\") || value.includes("\0")) return false
  if (value.includes("?" ) || value.includes("#")) return false
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  if (URL.canParse(value)) return false
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false
  return value.split("/").every((segment) => {
    if (segment === "" || segment === "." || segment === "..") return false
    if (segment.includes(":")) return false
    return true
  })
}

export function resolveContained(root: string, relative: string) {
  const base = path.resolve(root)
  const full = path.resolve(base, relative)
  if (full === base || !FSUtil.contains(base, full)) return undefined
  return full
}

export function sha256(input: string | Uint8Array) {
  return createHash("sha256").update(typeof input === "string" ? Buffer.from(input, "utf8") : input).digest("hex")
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

const formatIssue = SchemaIssue.makeFormatterDefault()
const decodeManifestResult = SchemaParser.decodeUnknownResult(Marketplace.BundleManifest)
const decodeCatalogResult = SchemaParser.decodeUnknownResult(Marketplace.CatalogFile)

const invalid = (message: string, bundleID?: string) =>
  new InvalidBundleError({ message, ...(bundleID === undefined ? {} : { bundleID }) })

export function normalizeManifest(raw: unknown, label = "bundle manifest"): Effect.Effect<BundleManifest, InvalidBundleError> {
  return Effect.gen(function* () {
    const decoded = decodeManifestResult(raw)
    if (Result.isFailure(decoded)) {
      return yield* invalid(`Invalid ${label}: ${formatIssue(decoded.failure)}`)
    }
    const manifest = decoded.success
    const bundleID = manifest.id
    if (!isSafeBundleID(manifest.id)) return yield* invalid(`Unsafe bundle id: ${manifest.id}`, manifest.id)
    if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1) {
      return yield* invalid(`Unsupported bundle schema version: ${manifest.schemaVersion}`, bundleID)
    }
    if (!VersionPattern.test(manifest.version)) {
      return yield* invalid(`Invalid bundle version: ${manifest.version}`, bundleID)
    }
    if (manifest.homepage !== undefined) {
      if (!URL.canParse(manifest.homepage) || !/^https?:$/.test(new URL(manifest.homepage).protocol)) {
        return yield* invalid(`Bundle homepage must be an http(s) URL`, bundleID)
      }
    }
    for (const [serverName, server] of Object.entries(manifest.mcp ?? {})) {
      if (!isSafeName(serverName)) return yield* invalid(`Unsafe MCP server name: ${serverName}`, bundleID)
      if (server.type === "local") {
        if (server.command.length === 0 || server.command.some((part) => part.length === 0 || part.includes("\0"))) {
          return yield* invalid(`MCP server ${serverName} has an invalid command`, bundleID)
        }
        if (server.cwd !== undefined && server.cwd.includes("\0")) {
          return yield* invalid(`MCP server ${serverName} has an invalid cwd`, bundleID)
        }
        for (const [key, value] of Object.entries(server.environment ?? {})) {
          if (!key || key.includes("=") || key.includes("\0") || value.includes("\0")) {
            return yield* invalid(`MCP server ${serverName} has an invalid environment entry`, bundleID)
          }
        }
      } else {
        let url: URL
        try {
          url = new URL(server.url)
        } catch {
          return yield* invalid(`MCP server ${serverName} has an invalid URL`, bundleID)
        }
        if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
          return yield* invalid(`MCP server ${serverName} URL must be http(s) without credentials`, bundleID)
        }
        if (url.protocol === "http:" && !isLoopback(url.hostname)) {
          return yield* invalid(`MCP server ${serverName} URL must use HTTPS`, bundleID)
        }
      }
    }
    for (const [name, command] of Object.entries(manifest.commands ?? {})) {
      if (!isSafeName(name)) return yield* invalid(`Unsafe command name: ${name}`, bundleID)
      if (command.template.includes("\0")) return yield* invalid(`Command ${name} has an invalid template`, bundleID)
    }
    const hooks = manifest.hooks ?? []
    const hookIDs = new Set<string>()
    for (const hook of hooks) {
      if (!isSafeName(hook.id)) return yield* invalid(`Unsafe hook id: ${hook.id}`, bundleID)
      if (hookIDs.has(hook.id)) return yield* invalid(`Duplicate hook id: ${hook.id}`, bundleID)
      hookIDs.add(hook.id)
      if (hook.command.includes("\0")) return yield* invalid(`Hook ${hook.id} has an invalid command`, bundleID)
      if (hook.timeout !== undefined && (hook.timeout < 100 || hook.timeout > 600000)) {
        return yield* invalid(`Hook ${hook.id} timeout is out of range`, bundleID)
      }
    }
    const skills: SkillRef[] = []
    const skillIDs = new Set<string>()
    const skillPaths: string[] = []
    for (const skill of manifest.skills ?? []) {
      if (!isSafeName(skill.id)) return yield* invalid(`Unsafe skill id: ${skill.id}`, bundleID)
      if (skillIDs.has(skill.id)) return yield* invalid(`Duplicate skill id: ${skill.id}`, bundleID)
      skillIDs.add(skill.id)
      const skillPath = (skill.path ?? `skills/${skill.id}`).replace(/\/+$/, "")
      if (!isSafeRelativePath(skillPath)) {
        return yield* invalid(`Skill ${skill.id} path is unsafe: ${skill.path ?? skillPath}`, bundleID)
      }
      if (skillPaths.some((other) => other === skillPath || other.startsWith(`${skillPath}/`) || skillPath.startsWith(`${other}/`))) {
        return yield* invalid(`Skill ${skill.id} path overlaps another skill path: ${skillPath}`, bundleID)
      }
      skillPaths.push(skillPath)
      skills.push({ ...skill, path: skillPath })
    }
    for (const permission of manifest.permissions ?? []) {
      if (!permission.resource || permission.resource.includes("\0")) {
        return yield* invalid(`Declared permission resource is invalid`, bundleID)
      }
    }
    return {
      ...manifest,
      schemaVersion: 1,
      skills,
      mcp: manifest.mcp ?? {},
      hooks,
      commands: manifest.commands ?? {},
      permissions: manifest.permissions ?? [],
    } satisfies BundleManifest
  })
}

function isLoopback(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1"
}

export function parseCatalogFile(raw: unknown, source?: string) {
  return Effect.gen(function* () {
    const decoded = decodeCatalogResult(raw)
    if (Result.isFailure(decoded)) {
      return yield* new CatalogError({
        message: `Invalid marketplace catalog: ${formatIssue(decoded.failure)}`,
        ...(source === undefined ? {} : { source }),
      })
    }
    return decoded.success
  })
}

export interface ResolvedSkillFile {
  readonly path: string
  readonly content: Uint8Array
  readonly size: number
  readonly sha256: string
}

export interface ResolvedSkill {
  readonly id: string
  readonly path: string
  readonly description?: string
  readonly files: ReadonlyArray<ResolvedSkillFile>
}

export interface ResolvedBundle {
  readonly manifest: BundleManifest
  readonly digest: string
  readonly skills: ReadonlyArray<ResolvedSkill>
  /** All installed files with paths relative to the bundle root. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly size: number; readonly sha256: string }>
}

export function resolveInlineBundle(
  manifest: BundleManifest,
  files: Readonly<Record<string, string>> | undefined,
): Effect.Effect<ResolvedBundle, InvalidBundleError> {
  return Effect.gen(function* () {
    const bundleID = manifest.id
    const entries = Object.entries(files ?? {})
    if (entries.length > LIMITS.files) return yield* invalid(`Bundle has too many files`, bundleID)
    let total = 0
    const encoded = new Map<string, Uint8Array>()
    for (const [filePath, text] of entries) {
      if (!isSafeRelativePath(filePath)) return yield* invalid(`Unsafe file path in bundle: ${filePath}`, bundleID)
      if (filePath.includes("..") || filePath.startsWith("/")) {
        return yield* invalid(`Unsafe file path in bundle: ${filePath}`, bundleID)
      }
      if (encoded.has(filePath)) return yield* invalid(`Duplicate file path in bundle: ${filePath}`, bundleID)
      const content = new TextEncoder().encode(text)
      if (content.byteLength > LIMITS.fileBytes) return yield* invalid(`File is too large: ${filePath}`, bundleID)
      total += content.byteLength
      if (total > LIMITS.totalBytes) return yield* invalid(`Bundle exceeds total size limit`, bundleID)
      encoded.set(filePath, content)
    }
    const skills = yield* collectSkillFiles(manifest, encoded, (filePath) => `File ${filePath} is not inside a declared skill path`)
    return makeResolvedBundle(manifest, skills)
  })
}

export function resolveLocalBundle(
  fs: FSUtil.Interface,
  bundleDir: string,
  manifest: BundleManifest,
): Effect.Effect<ResolvedBundle, InvalidBundleError | OperationError> {
  return Effect.gen(function* () {
    const root = path.resolve(bundleDir)
    const rootEntries = yield* fs.readDirectoryEntries(root).pipe(
      Effect.mapError((cause) => new OperationError({ message: `Unable to read bundle directory: ${errorText(cause)}`, path: root })),
    )
    const files: Array<{ path: string; full: string; size: number }> = []
    let visited = 0
    const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }]
    for (const item of queue) {
      const entries = item.dir === root
        ? rootEntries
        : yield* fs.readDirectoryEntries(item.dir).pipe(
            Effect.mapError((cause) => new OperationError({ message: `Unable to read bundle directory: ${errorText(cause)}`, path: item.dir })),
          )
      for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith(".")) continue
        visited += 1
        if (visited > LIMITS.visitedEntries) return yield* invalid(`Bundle has too many entries`, manifest.id)
        if (entry.name.includes("/") || entry.name.includes("\\") || entry.name.includes("\0")) {
          return yield* invalid(`Unsafe entry name in bundle: ${entry.name}`, manifest.id)
        }
        const rel = item.rel ? `${item.rel}/${entry.name}` : entry.name
        const full = path.join(item.dir, entry.name)
        if (!FSUtil.contains(root, full)) return yield* invalid(`Bundle entry escapes its directory: ${rel}`, manifest.id)
        if (entry.type === "SymbolicLink") return yield* invalid(`Symbolic links are not allowed in bundles: ${rel}`, manifest.id)
        if (entry.type === "Directory") {
          if (item.depth >= LIMITS.depth) return yield* invalid(`Bundle directory nesting is too deep`, manifest.id)
          queue.push({ dir: full, rel, depth: item.depth + 1 })
          continue
        }
        if (entry.type !== "File") return yield* invalid(`Unsupported entry type in bundle: ${rel}`, manifest.id)
        const info = yield* fs.stat(full).pipe(
          Effect.mapError((cause) => new OperationError({ message: `Unable to stat bundle file: ${errorText(cause)}`, path: full })),
        )
        files.push({ path: rel, full, size: Number(info.size ?? 0) })
      }
    }
    const declared = (manifest.skills ?? []).map((skill) => (skill.path ?? `skills/${skill.id}`).replace(/\/+$/, ""))
    const encoded = new Map<string, Uint8Array>()
    let total = 0
    let installedCount = 0
    for (const file of files) {
      const owning = declared.find((prefix) => file.path.startsWith(`${prefix}/`))
      if (!owning) continue
      if (!isSafeRelativePath(file.path)) return yield* invalid(`Unsafe file path in bundle: ${file.path}`, manifest.id)
      installedCount += 1
      if (installedCount > LIMITS.files) return yield* invalid(`Bundle has too many files`, manifest.id)
      if (file.size > LIMITS.fileBytes) return yield* invalid(`File is too large: ${file.path}`, manifest.id)
      const content = yield* fs.readFile(file.full).pipe(
        Effect.mapError((cause) => new OperationError({ message: `Unable to read bundle file: ${errorText(cause)}`, path: file.full })),
      )
      if (content.byteLength > LIMITS.fileBytes) return yield* invalid(`File is too large: ${file.path}`, manifest.id)
      total += content.byteLength
      if (total > LIMITS.totalBytes) return yield* invalid(`Bundle exceeds total size limit`, manifest.id)
      encoded.set(file.path, content)
    }
    const skills = yield* collectSkillFiles(manifest, encoded, (filePath) => `File ${filePath} is not inside a declared skill path`)
    return makeResolvedBundle(manifest, skills)
  })
}

function collectSkillFiles(
  manifest: BundleManifest,
  encoded: ReadonlyMap<string, Uint8Array>,
  outsideMessage: (path: string) => string,
): Effect.Effect<Array<ResolvedSkill>, InvalidBundleError> {
  return Effect.gen(function* () {
    const declared = (manifest.skills ?? []).map((skill) => (skill.path ?? `skills/${skill.id}`).replace(/\/+$/, ""))
    for (const filePath of encoded.keys()) {
      if (!declared.some((prefix) => filePath.startsWith(`${prefix}/`))) {
        return yield* invalid(outsideMessage(filePath), manifest.id)
      }
    }
    const skills: ResolvedSkill[] = []
    for (const skill of manifest.skills ?? []) {
      const prefix = `${skill.path}/`
      const files: ResolvedSkillFile[] = []
      for (const [filePath, content] of [...encoded.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
        if (!filePath.startsWith(prefix)) continue
        const relative = filePath.slice(prefix.length)
        if (!isSafeRelativePath(relative)) {
          return yield* invalid(`Unsafe skill file path: ${filePath}`, manifest.id)
        }
        if (files.length >= LIMITS.files) return yield* invalid(`Skill ${skill.id} has too many files`, manifest.id)
        files.push({ path: relative, content, size: content.byteLength, sha256: sha256(content) })
      }
      if (!files.some((file) => file.path === "SKILL.md")) {
        return yield* invalid(`Skill ${skill.id} is missing SKILL.md at ${skill.path}`, manifest.id)
      }
      skills.push({
        id: skill.id,
        path: skill.path!,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        files,
      })
    }
    return skills
  })
}

function makeResolvedBundle(manifest: BundleManifest, skills: ReadonlyArray<ResolvedSkill>): ResolvedBundle {
  const files = skills
    .flatMap((skill) =>
      skill.files.map((file) => ({
        path: `${skill.path}/${file.path}`,
        size: file.size,
        sha256: file.sha256,
      })),
    )
    .toSorted((a, b) => a.path.localeCompare(b.path))
  const digest = sha256(stableStringify({ manifest, files: files.map((file) => [file.path, file.sha256]) }))
  return { manifest, digest, skills, files }
}

export function errorText(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message
  return String(error)
}

export function bundleSummary(bundle: ResolvedBundle): Marketplace.CatalogBundleSummary {
  const manifest = bundle.manifest
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    ...(manifest.description === undefined ? {} : { description: manifest.description }),
    ...(manifest.author === undefined ? {} : { author: manifest.author }),
    ...(manifest.tags === undefined ? {} : { tags: manifest.tags }),
    digest: bundle.digest,
    counts: {
      skills: bundle.skills.length,
      mcpServers: Object.keys(manifest.mcp ?? {}).length,
      hooks: (manifest.hooks ?? []).length,
      commands: Object.keys(manifest.commands ?? {}).length,
    },
  }
}
