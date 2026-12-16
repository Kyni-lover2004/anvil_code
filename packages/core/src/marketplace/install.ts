export * as MarketplaceInstall from "./install.js"

import path from "path"
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import { Flock } from "@opencode/util/flock"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Marketplace } from "@opencode/schema/marketplace"
import type { InstalledBundle, Scope } from "@opencode/schema/marketplace"
import {
  BundleNotFoundError,
  CatalogError,
  ConflictError,
  ConfigError,
  InvalidBundleError,
  NotInstalledError,
  OperationError,
  ReviewRequiredError,
} from "./errors.js"
import * as ConfigFile from "./config-file.js"
import type { Registry, ScopeTarget } from "./config-file.js"
import * as Review from "./review.js"
import * as Validation from "./validation.js"
import type * as Catalog from "./catalog.js"

export interface InstallDeps {
  readonly fs: FSUtil.Interface
  readonly global: Global.Interface
  readonly location: { readonly directory: string }
  readonly loadCatalog: (source: string) => Effect.Effect<Catalog.CatalogData, any>
}

function lstatSafe(fs: FSUtil.Interface, target: string) {
  return fs.lstat(target).pipe(
    Effect.map((info) => info as { readonly type?: string } | undefined),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
    Effect.mapError((cause) => new OperationError({ message: `Unable to inspect ${target}: ${Validation.errorText(cause)}`, path: target })),
  )
}

function withLock<A, E>(global: Global.Interface, key: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E | OperationError> {
  return Effect.scoped(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const lease = yield* restore(
          Effect.tryPromise({
            try: (signal) => Flock.acquire(key, { dir: path.join(global.state, "locks"), signal }),
            catch: (cause) =>
              new OperationError({ message: `Unable to acquire marketplace lock: ${Validation.errorText(cause)}` }),
          }),
        )
        yield* Effect.addFinalizer(() => Effect.promise(() => lease.release()).pipe(Effect.ignore))
        return yield* restore(effect)
      }),
    ),
  )
}

export function install(input: {
  readonly deps: InstallDeps
  readonly request: Marketplace.InstallInput
}): Effect.Effect<Marketplace.InstallResult, MarketplaceInstallError> {
  const { deps, request } = input
  const scope: Scope = request.scope ?? "user"
  return Effect.gen(function* () {
    const data = yield* deps.loadCatalog(request.source)
    const bundle = data.bundles.get(request.bundleID)
    if (!bundle) {
      return yield* new BundleNotFoundError({ bundleID: request.bundleID, source: request.source })
    }
    if (bundle.digest !== request.digest) {
      return yield* new ReviewRequiredError({
        message: "Catalog bundle changed since review; review the bundle again before installing",
        expected: request.digest,
        actual: bundle.digest,
      })
    }
    const target = yield* ConfigFile.resolveTarget({
      scope,
      location: deps.location,
      global: deps.global,
      fs: deps.fs,
    })
    return yield* withLock(
      deps.global,
      target.registryPath,
      installLocked({ deps, request, bundle, scope, target }),
    )
  })
}

export type MarketplaceInstallError =
  | OperationError
  | ConfigError
  | ConflictError
  | BundleNotFoundError
  | ReviewRequiredError
  | NotInstalledError
  | InvalidBundleError
  | CatalogError

function installLocked(input: {
  readonly deps: InstallDeps
  readonly request: Marketplace.InstallInput
  readonly bundle: Validation.ResolvedBundle
  readonly scope: Scope
  readonly target: ScopeTarget
}) {
  const { deps, request, bundle, scope, target } = input
  const { fs } = deps
  const bundleID = bundle.manifest.id
  return Effect.gen(function* () {
    const config = yield* ConfigFile.readConfig(fs, target.configPath)
    const registryState = yield* ConfigFile.readRegistry(fs, target)
    const installed = registryState.registry.bundles[bundleID]
    const bundleDir = path.join(target.skillsRoot, bundleID)
    const existingSkill = yield* lstatSafe(fs, bundleDir)
    if (existingSkill && existingSkill.type === "SymbolicLink") {
      return yield* new ConflictError({
        message: `Skill directory is a symbolic link: ${bundleDir}`,
        bundleID,
        conflicts: [{ kind: "skill", name: bundleID, message: "Skill directory is a symbolic link" }],
      })
    }
    if (existingSkill && existingSkill.type !== "Directory") {
      return yield* new ConflictError({
        message: `Skill directory path is not a directory: ${bundleDir}`,
        bundleID,
        conflicts: [{ kind: "skill", name: bundleID, message: "Skill directory path exists and is not a directory" }],
      })
    }
    const skillsRootInfo = yield* lstatSafe(fs, target.skillsRoot)
    if (skillsRootInfo && skillsRootInfo.type !== "Directory") {
      return yield* new ConflictError({
        message: `Skills root is not a regular directory: ${target.skillsRoot}`,
        bundleID,
        conflicts: [{ kind: "skill", name: bundleID, message: "Skills root is not a regular directory" }],
      })
    }
    const conflicts = Review.computeConflicts({
      bundle,
      scope,
      target,
      configData: config.data,
      registry: registryState.registry,
      ...(installed === undefined ? {} : { installed }),
      skillDirectoryExists: existingSkill !== undefined,
    })
    if (conflicts.length > 0 && !request.force) {
      return yield* new ConflictError({
        message: `Bundle ${bundleID} conflicts with existing configuration; review and pass force to overwrite`,
        bundleID,
        conflicts,
      })
    }
    const entries = Review.manifestConfigEntries(bundle.manifest)
    const previousEntries = installed ? Review.manifestConfigEntries(installed.manifest) : []
    const nextConfigText = yield* buildInstallConfig({
      fs,
      configPath: target.configPath,
      configText: config.text,
      configData: config.data,
      entries,
      previousEntries,
      nextLabels: new Set(entries.map((entry) => entry.label)),
    })
    const configChanged = entries.length > 0 && nextConfigText !== config.text

    // Stale keys removed from a previous manifest are also reflected in the installed registry.
    const nextRegistry: Registry = {
      version: 1,
      bundles: {
        ...registryState.registry.bundles,
        [bundleID]: makeInstalled({
          bundle,
          scope,
          source: request.source,
          target,
          configPath: target.configPath,
        }),
      },
    }
    const hasSkills = bundle.skills.length > 0
    const removeStaleSkills = !hasSkills && installed?.skillsDirectory !== undefined && existingSkill?.type === "Directory"
    const token = randomUUID()
    const stagingDir = path.join(target.skillsRoot, `.${bundleID}.staging-${token}`)
    const backupDir = path.join(target.skillsRoot, `.${bundleID}.backup-${token}`)
    if (hasSkills) {
      yield* stageSkills(fs, stagingDir, bundle).pipe(
        Effect.onInterrupt(() => fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
        Effect.tapError(() => fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
      )
    }

    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        let movedOld = false
        let movedNew = false
        let wroteConfig = false
        const rollback = Effect.gen(function* () {
          if (wroteConfig) yield* ConfigFile.restoreFile(fs, target.configPath, config.text)
          if (movedNew) yield* fs.remove(bundleDir, { recursive: true, force: true }).pipe(Effect.ignore)
          if (movedOld) {
            yield* fs.rename(backupDir, bundleDir).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to restore marketplace skill directory", { bundleDir, backupDir, cause }),
              ),
            )
          }
          yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
        }).pipe(Effect.ignore)

        if (hasSkills) {
          yield* fs.ensureDir(target.skillsRoot)
          if (existingSkill) {
            yield* fs.rename(bundleDir, backupDir).pipe(
              Effect.mapError((cause) => new OperationError({ message: `Unable to stage existing skill directory: ${Validation.errorText(cause)}`, path: bundleDir })),
            )
            movedOld = true
          }
          yield* fs.rename(stagingDir, bundleDir).pipe(
            Effect.tapError(() => rollback),
            Effect.mapError((cause) => new OperationError({ message: `Unable to install skill files: ${Validation.errorText(cause)}`, path: bundleDir })),
          )
          movedNew = true
        } else if (removeStaleSkills && existingSkill) {
          yield* fs.rename(bundleDir, backupDir).pipe(
            Effect.mapError((cause) => new OperationError({ message: `Unable to remove stale skill directory: ${Validation.errorText(cause)}`, path: bundleDir })),
          )
          movedOld = true
        }

        if (configChanged) {
          yield* ConfigFile.atomicWrite(fs, target.configPath, nextConfigText).pipe(
            Effect.tapError(() => rollback),
          )
          wroteConfig = true
        }

        // Registry is the commit point for ownership. Roll back config and skills when it fails.
        yield* ConfigFile.atomicWrite(fs, target.registryPath, ConfigFile.serializeRegistry(nextRegistry)).pipe(
          Effect.tapError(() => rollback),
        )

        if (movedOld) yield* fs.remove(backupDir, { recursive: true, force: true }).pipe(Effect.ignore)
      }),
    )

    return {
      installed: nextRegistry.bundles[bundleID]!,
      configPath: target.configPath,
      ...(hasSkills ? { skillsDirectory: bundleDir } : {}),
      configChanged,
    } satisfies Marketplace.InstallResult
  })
}

function makeInstalled(input: {
  readonly bundle: Validation.ResolvedBundle
  readonly scope: Scope
  readonly source: string
  readonly target: ScopeTarget
  readonly configPath: string
}): InstalledBundle {
  const { bundle, scope, source, target, configPath } = input
  return {
    id: bundle.manifest.id,
    name: bundle.manifest.name,
    version: bundle.manifest.version,
    scope,
    source,
    digest: bundle.digest,
    installedAt: Date.now(),
    manifest: bundle.manifest,
    configPath,
    ...(bundle.skills.length > 0 ? { skillsDirectory: path.join(target.skillsRoot, bundle.manifest.id) } : {}),
    files: bundle.files.map((file) => ({ path: file.path, size: file.size, sha256: file.sha256 })),
  }
}

function stageSkills(fs: FSUtil.Interface, stagingDir: string, bundle: Validation.ResolvedBundle) {
  return Effect.gen(function* () {
    yield* fs.ensureDir(stagingDir)
    for (const skill of bundle.skills) {
      if (!Validation.isSafeName(skill.id)) {
        return yield* new OperationError({ message: `Unsafe skill id: ${skill.id}` })
      }
      for (const file of skill.files) {
        if (!Validation.isSafeRelativePath(file.path)) {
          return yield* new OperationError({ message: `Unsafe skill file path: ${file.path}` })
        }
        const full = Validation.resolveContained(path.join(stagingDir, skill.id), file.path)
        if (!full) return yield* new OperationError({ message: `Skill file escapes install directory: ${file.path}` })
        yield* fs.writeWithDirs(full, file.content, 0o644).pipe(
          Effect.mapError((cause) => new OperationError({ message: `Unable to write skill file ${full}: ${Validation.errorText(cause)}`, path: full })),
        )
      }
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof OperationError
        ? cause
        : new OperationError({ message: `Unable to stage skill files: ${Validation.errorText(cause)}` }),
    ),
  )
}

function buildInstallConfig(input: {
  readonly fs: FSUtil.Interface
  readonly configPath: string
  readonly configText: string | undefined
  readonly configData: Record<string, unknown>
  readonly entries: ReadonlyArray<Review.ConfigEntry>
  readonly previousEntries: ReadonlyArray<Review.ConfigEntry>
  readonly nextLabels: ReadonlySet<string>
}): Effect.Effect<string, ConfigError | OperationError> {
  const { configPath, configText, configData, entries, previousEntries, nextLabels } = input
  return Effect.gen(function* () {
    const base = configText === undefined || configText.trim().length === 0 ? "{}" : configText
    let data = configData
    let text = base
    // Remove config keys owned by the previous version that the new manifest no longer declares,
    // but only while the value is still exactly what was installed.
    for (const stale of previousEntries) {
      if (nextLabels.has(stale.label)) continue
      const current = ConfigFile.getAtPath(data, stale.segments)
      if (current === undefined) continue
      if (!ConfigFile.sameValue(current, stale.value)) continue
      yield* ConfigFile.checkContainer(data, stale.segments, configPath)
      text = ConfigFile.applyRemove(text, stale.segments)
      data = yield* ConfigFile.parseConfigText(text, configPath)
    }
    for (const entry of entries) {
      const existing = ConfigFile.getAtPath(data, entry.segments)
      if (existing !== undefined && ConfigFile.sameValue(existing, entry.value)) continue
      yield* ConfigFile.checkContainer(data, entry.segments, configPath)
      text = ConfigFile.applySet(text, entry.segments, entry.value)
      data = yield* ConfigFile.parseConfigText(text, configPath)
    }
    const expected = ConfigFile.getAtPath(data, entries[0]?.segments ?? [])
    if (entries.length > 0 && expected === undefined) {
      return yield* new ConfigError({ message: "Configuration update did not apply", path: configPath })
    }
    const parsed = yield* ConfigFile.parseConfigText(text, configPath)
    for (const entry of entries) {
      const result = ConfigFile.getAtPath(parsed, entry.segments)
      if (result === undefined || !ConfigFile.sameValue(result, entry.value)) {
        return yield* new ConfigError({ message: `Configuration update did not persist ${entry.label}`, path: configPath })
      }
    }
    return text.endsWith("\n") ? text : text + "\n"
  })
}

export function uninstall(input: {
  readonly deps: InstallDeps
  readonly request: Marketplace.UninstallInput
}): Effect.Effect<Marketplace.UninstallResult, MarketplaceInstallError> {
  const { deps, request } = input
  return Effect.gen(function* () {
    const scope = request.scope ?? (yield* detectScope(deps, request.bundleID))
    const target = yield* ConfigFile.resolveTarget({
      scope,
      location: deps.location,
      global: deps.global,
      fs: deps.fs,
    })
    return yield* withLock(deps.global, target.registryPath, uninstallLocked({ deps, request, scope, target }))
  })
}

function detectScope(deps: InstallDeps, bundleID: string): Effect.Effect<Scope, OperationError> {
  return Effect.gen(function* () {
    const project = yield* ConfigFile.resolveTarget({
      scope: "project",
      location: deps.location,
      global: deps.global,
      fs: deps.fs,
    })
    const projectRegistry = yield* ConfigFile.readRegistry(deps.fs, project)
    if (projectRegistry.registry.bundles[bundleID]) return "project" as const
    return "user" as const
  })
}

function uninstallLocked(input: {
  readonly deps: InstallDeps
  readonly request: Marketplace.UninstallInput
  readonly scope: Scope
  readonly target: ScopeTarget
}): Effect.Effect<Marketplace.UninstallResult, MarketplaceInstallError> {
  const { deps, request, scope, target } = input
  const { fs } = deps
  const bundleID = request.bundleID
  return Effect.gen(function* () {
    const config = yield* ConfigFile.readConfig(fs, target.configPath)
    const registryState = yield* ConfigFile.readRegistry(fs, target)
    const installed = registryState.registry.bundles[bundleID]
    if (!installed) return yield* new NotInstalledError({ bundleID, scope })
    const bundleDir = path.join(target.skillsRoot, bundleID)
    const existingSkill = yield* lstatSafe(fs, bundleDir)
    if (existingSkill && existingSkill.type !== "Directory") {
      return yield* new OperationError({
        message: `Refusing to remove non-directory skill path: ${bundleDir}`,
        path: bundleDir,
      })
    }
    const removedKeys: string[] = []
    const preservedKeys: string[] = []
    let nextConfigText = config.text ?? ""
    let data = config.data
    for (const entry of Review.manifestConfigEntries(installed.manifest)) {
      const current = ConfigFile.getAtPath(data, entry.segments)
      if (current === undefined) continue
      if (!ConfigFile.sameValue(current, entry.value)) {
        preservedKeys.push(entry.label)
        continue
      }
      yield* ConfigFile.checkContainer(data, entry.segments, target.configPath)
      nextConfigText = ConfigFile.applyRemove(nextConfigText, entry.segments)
      data = yield* ConfigFile.parseConfigText(nextConfigText, target.configPath)
      removedKeys.push(entry.label)
    }
    const configChanged = removedKeys.length > 0 && nextConfigText !== config.text
    if (configChanged) nextConfigText = ConfigFile.pruneEmptyConfig(nextConfigText)
    const nextBundles: Record<string, InstalledBundle> = {}
    for (const [id, bundle] of Object.entries(registryState.registry.bundles)) {
      if (id !== bundleID) nextBundles[id] = bundle
    }
    const nextRegistry: Registry = { version: 1, bundles: nextBundles }
    const token = randomUUID()
    const backupDir = path.join(target.skillsRoot, `.${bundleID}.removed-${token}`)
    const removingSkills = existingSkill !== undefined && installed.skillsDirectory !== undefined

    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        let moved = false
        let wroteConfig = false
        const rollback = Effect.gen(function* () {
          if (wroteConfig) yield* ConfigFile.restoreFile(fs, target.configPath, config.text)
          if (moved) {
            yield* fs.rename(backupDir, bundleDir).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to restore marketplace skill directory", { bundleDir, backupDir, cause }),
              ),
            )
          }
        }).pipe(Effect.ignore)

        if (removingSkills) {
          yield* fs.rename(bundleDir, backupDir).pipe(
            Effect.mapError((cause) => new OperationError({ message: `Unable to remove skill directory: ${Validation.errorText(cause)}`, path: bundleDir })),
          )
          moved = true
        }
        if (configChanged) {
          yield* ConfigFile.atomicWrite(fs, target.configPath, nextConfigText).pipe(Effect.tapError(() => rollback))
          wroteConfig = true
        }
        yield* ConfigFile.atomicWrite(fs, target.registryPath, ConfigFile.serializeRegistry(nextRegistry)).pipe(
          Effect.tapError(() => rollback),
        )
        if (moved) yield* fs.remove(backupDir, { recursive: true, force: true }).pipe(Effect.ignore)
      }),
    )

    return {
      bundleID,
      scope,
      configPath: target.configPath,
      removedConfigKeys: removedKeys,
      preservedConfigKeys: preservedKeys,
      removedSkills: removingSkills,
    } satisfies Marketplace.UninstallResult
  })
}

export function listInstalled(input: {
  readonly deps: InstallDeps
  readonly scope?: Scope
}): Effect.Effect<ReadonlyArray<InstalledBundle>, OperationError> {
  const { deps } = input
  return Effect.gen(function* () {
    const scopes: Scope[] = input.scope ? [input.scope] : ["project", "user"]
    const bundles: InstalledBundle[] = []
    for (const scope of scopes) {
      const target = yield* ConfigFile.resolveTarget({
        scope,
        location: deps.location,
        global: deps.global,
        fs: deps.fs,
      })
      const registry = yield* ConfigFile.readRegistry(deps.fs, target)
      bundles.push(...Object.values(registry.registry.bundles).filter((bundle) => bundle.scope === scope))
    }
    return bundles.toSorted((a, b) => a.id.localeCompare(b.id))
  })
}

