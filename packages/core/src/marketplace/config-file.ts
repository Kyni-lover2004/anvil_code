export * as MarketplaceConfigFile from "./config-file.js"

import { configBase, projectDirectory } from "@opencode/util/profile"
import path from "path"
import { randomUUID } from "node:crypto"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import { Effect, Schema, SchemaParser, Result, SchemaIssue } from "effect"
import { isRecord } from "@opencode/util/record"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Marketplace } from "@opencode/schema/marketplace"
import { ConfigError, OperationError } from "./errors.js"
import * as Validation from "./validation.js"

export interface ScopeTarget {
  readonly scope: Marketplace.Scope
  readonly configPath: string
  readonly skillsRoot: string
  readonly registryPath: string
}

export interface Registry {
  readonly version: 1
  readonly bundles: Readonly<Record<string, Marketplace.InstalledBundle>>
}

const RegistryFile = Schema.Struct({
  version: Schema.Literal(1).pipe(Schema.optional),
  bundles: Schema.Record(Schema.String, Marketplace.InstalledBundle),
})

const decodeRegistry = SchemaParser.decodeUnknownResult(RegistryFile)
const formatIssue = SchemaIssue.makeFormatterDefault()

const formatting = { tabSize: 2, insertSpaces: true } as const

export function resolveTarget(input: {
  readonly scope: Marketplace.Scope
  readonly location: { readonly directory: string }
  readonly global: Global.Interface
  readonly fs: FSUtil.Interface
}): Effect.Effect<ScopeTarget, OperationError> {
  const { scope, location, global, fs } = input
  return Effect.gen(function* () {
    if (scope === "user") {
      const candidates = [path.join(global.config, configBase + ".json"), path.join(global.config, configBase + ".jsonc")]
      const existing: string[] = []
      for (const candidate of candidates) {
        if (yield* fs.isFile(candidate)) existing.push(candidate)
      }
      return {
        scope,
        configPath: existing.at(-1) ?? path.join(global.config, configBase + ".jsonc"),
        skillsRoot: path.join(global.config, "skills"),
        registryPath: path.join(global.data, "marketplace", "installed.json"),
      } satisfies ScopeTarget
    }
    const project = location.directory
    const candidates = [
      path.join(project, configBase + ".json"),
      path.join(project, configBase + ".jsonc"),
      path.join(project, projectDirectory, configBase + ".json"),
      path.join(project, projectDirectory, configBase + ".jsonc"),
    ]
    let configPath: string | undefined
    for (const candidate of candidates) {
      if (yield* fs.isFile(candidate)) {
        configPath = candidate
        break
      }
    }
    return {
      scope,
      configPath: configPath ?? path.join(project, configBase + ".jsonc"),
      skillsRoot: path.join(project, projectDirectory, "skills"),
      registryPath: path.join(project, projectDirectory, "marketplace", "installed.json"),
    } satisfies ScopeTarget
  }).pipe(
    Effect.mapError((error) => new OperationError({ message: Validation.errorText(error) })),
  )
}

export function parseConfigText(text: string, filepath: string): Effect.Effect<Record<string, unknown>, ConfigError> {
  return Effect.suspend(() => {
    const errors: ParseError[] = []
    const parsed: unknown = parse(text, errors, { allowTrailingComma: true })
    if (errors.length > 0) {
      return Effect.fail(new ConfigError({ message: `Configuration contains invalid JSON or JSONC`, path: filepath }))
    }
    if (!isRecord(parsed)) {
      return Effect.fail(new ConfigError({ message: "Configuration root must be an object", path: filepath }))
    }
    return Effect.succeed(parsed)
  })
}

export function readConfig(
  fs: FSUtil.Interface,
  filepath: string,
): Effect.Effect<{ readonly text: string | undefined; readonly data: Record<string, unknown> }, ConfigError | OperationError> {
  return Effect.gen(function* () {
    const text = yield* fs.readFileStringSafe(filepath).pipe(
      Effect.mapError((cause) => new OperationError({ message: `Unable to read configuration: ${Validation.errorText(cause)}`, path: filepath })),
    )
    if (text === undefined) return { text: undefined, data: {} }
    const data = yield* parseConfigText(text, filepath)
    return { text, data }
  })
}

export function getAtPath(data: unknown, segments: ReadonlyArray<string>): unknown {
  let current: unknown = data
  for (const segment of segments) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

export function checkContainer(data: Record<string, unknown>, segments: ReadonlyArray<string>, filepath: string): Effect.Effect<void, ConfigError> {
  return Effect.gen(function* () {
    let current: unknown = data
    for (let index = 0; index < segments.length - 1; index++) {
      const segment = segments[index]!
      if (!isRecord(current)) {
        return yield* new ConfigError({ message: `Configuration path ${segments.slice(0, index).join(".")} is not an object`, path: filepath })
      }
      if (!Object.hasOwn(current, segment)) return
      const next = current[segment]
      if (!isRecord(next)) {
        return yield* new ConfigError({
          message: `Configuration path ${segments.slice(0, index + 1).join(".")} is not an object`,
          path: filepath,
        })
      }
      current = next
    }
  })
}

export function applySet(text: string, segments: ReadonlyArray<string>, value: unknown): string {
  return applyEdits(text, modify(text, [...segments], value, { formattingOptions: formatting }))
}

export function applyRemove(text: string, segments: ReadonlyArray<string>): string {
  return applyEdits(text, modify(text, [...segments], undefined, { formattingOptions: formatting }))
}

export function pruneEmptyConfig(text: string): string {
  let current = text
  const parseSafe = (value: string): Record<string, unknown> | undefined => {
    const errors: ParseError[] = []
    const parsed = parse(value, errors, { allowTrailingComma: true })
    return errors.length === 0 && isRecord(parsed) ? parsed : undefined
  }
  const parsed = parseSafe(current)
  if (!parsed) return current
  const mcp = parsed.mcp
  if (isRecord(mcp)) {
    const servers = mcp.servers
    if (isRecord(servers) && Object.keys(servers).length === 0 && mcp.timeout === undefined) {
      current = applyRemove(current, ["mcp"])
    } else if (isRecord(servers) && Object.keys(servers).length === 0) {
      current = applyRemove(current, ["mcp", "servers"])
    }
  }
  for (const key of ["commands", "hooks"] as const) {
    const value = parsed[key]
    if (isRecord(value) && Object.keys(value).length === 0) current = applyRemove(current, [key])
  }
  return current
}

export function readRegistry(
  fs: FSUtil.Interface,
  target: ScopeTarget,
): Effect.Effect<{ readonly text: string | undefined; readonly registry: Registry }, OperationError> {
  return Effect.gen(function* () {
    const text = yield* fs.readFileStringSafe(target.registryPath).pipe(
      Effect.mapError((cause) => new OperationError({ message: `Unable to read marketplace registry: ${Validation.errorText(cause)}`, path: target.registryPath })),
    )
    if (text === undefined) return { text: undefined, registry: { version: 1, bundles: {} } }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      return yield* new OperationError({
        message: `Marketplace registry is corrupt: ${Validation.errorText(error)}`,
        path: target.registryPath,
      })
    }
    const decoded = decodeRegistry(raw)
    if (Result.isFailure(decoded)) {
      return yield* new OperationError({
        message: `Marketplace registry is invalid: ${formatIssue(decoded.failure)}`,
        path: target.registryPath,
      })
    }
    const bundles: Record<string, Marketplace.InstalledBundle> = {}
    for (const [id, bundle] of Object.entries(decoded.success.bundles)) {
      if (!Validation.isSafeBundleID(id) || bundle.id !== id) {
        return yield* new OperationError({ message: `Marketplace registry has an invalid bundle id: ${id}`, path: target.registryPath })
      }
      bundles[id] = bundle
    }
    return { text, registry: { version: 1, bundles } }
  })
}

export function serializeRegistry(registry: Registry) {
  return JSON.stringify(registry, null, 2) + "\n"
}

export function atomicWrite(fs: FSUtil.Interface, filepath: string, text: string): Effect.Effect<void, OperationError> {
  const temp = `${filepath}.tmp-${randomUUID()}`
  return Effect.gen(function* () {
    yield* fs.ensureDir(path.dirname(filepath))
    yield* fs.writeWithDirs(temp, text, 0o600)
    yield* fs.rename(temp, filepath)
  }).pipe(
    Effect.mapError((cause) => new OperationError({ message: `Unable to write ${filepath}: ${Validation.errorText(cause)}`, path: filepath })),
    Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)),
  )
}

export function restoreFile(fs: FSUtil.Interface, filepath: string, text: string | undefined) {
  return text === undefined
    ? fs.remove(filepath, { force: true }).pipe(Effect.ignore)
    : atomicWrite(fs, filepath, text).pipe(
        Effect.catchCause((cause) => Effect.logWarning("failed to restore marketplace file", { filepath, cause })),
      )
}

export function sameValue(a: unknown, b: unknown) {
  return Validation.stableStringify(a) === Validation.stableStringify(b)
}
