export * as MarketplaceReview from "./review.js"

import { Marketplace } from "@opencode/schema/marketplace"
import type { BundleManifest, CatalogBundleSummary, Risk, Scope } from "@opencode/schema/marketplace"
import type { HookEntry, InstalledBundle } from "@opencode/schema/marketplace"
import * as ConfigFile from "./config-file.js"
import type { Registry } from "./config-file.js"
import * as Validation from "./validation.js"

export interface Conflict {
  readonly kind: "skill" | "mcp" | "hook" | "command"
  readonly name: string
  readonly message: string
}

export interface ConfigEntry {
  readonly kind: "mcp" | "hook" | "command"
  readonly name: string
  readonly label: string
  readonly segments: ReadonlyArray<string>
  readonly value: unknown
}

export const riskOrder: Record<Risk, number> = { low: 0, medium: 1, high: 2 }

export const maxRisk = (a: Risk, b: Risk): Risk => (riskOrder[a] >= riskOrder[b] ? a : b)

export function hookConfigValue(hook: HookEntry): Record<string, unknown> {
  return {
    event: hook.event,
    command: hook.command,
    ...(hook.timeout === undefined ? {} : { timeout: hook.timeout }),
    ...(hook.matcher === undefined ? {} : { matcher: hook.matcher }),
    ...(hook.description === undefined ? {} : { description: hook.description }),
  }
}

export function manifestConfigEntries(manifest: BundleManifest): ConfigEntry[] {
  const entries: ConfigEntry[] = []
  for (const [name, server] of Object.entries(manifest.mcp ?? {})) {
    entries.push({
      kind: "mcp",
      name,
      label: `mcp:${name}`,
      segments: ["mcp", "servers", name],
      value: server,
    })
  }
  for (const [name, command] of Object.entries(manifest.commands ?? {})) {
    entries.push({
      kind: "command",
      name,
      label: `command:${name}`,
      segments: ["commands", name],
      value: command,
    })
  }
  for (const hook of manifest.hooks ?? []) {
    const key = `${manifest.id}/${hook.id}`
    entries.push({
      kind: "hook",
      name: key,
      label: `hook:${key}`,
      segments: ["hooks", key],
      value: hookConfigValue(hook),
    })
  }
  return entries
}

export function declaredCapabilityRisk(kind: string): Risk {
  switch (kind) {
    case "process":
      return "high"
    case "network":
    case "filesystem":
    case "environment":
      return "medium"
    default:
      return "low"
  }
}

function collectPermissions(manifest: BundleManifest): Marketplace.RequestedPermission[] {
  const permissions: Marketplace.RequestedPermission[] = []
  const seen = new Set<string>()
  const add = (kind: string, resource: string, reason: string, risk: Risk) => {
    const key = `${kind}:${resource}`
    if (seen.has(key)) return
    seen.add(key)
    permissions.push({ kind, resource, reason, risk })
  }
  for (const skill of manifest.skills ?? []) {
    add(
      "filesystem",
      `skills/${skill.id}`,
      "Loads skill instructions and resource files from the installed skill directory.",
      "low",
    )
  }
  for (const [name, server] of Object.entries(manifest.mcp ?? {})) {
    if (server.type === "local") {
      add(
        "process",
        `mcp:${name}:${server.command.join(" ")}`,
        "Starts a local MCP server process when the session loads MCP tools.",
        "high",
      )
      for (const [env] of Object.entries(server.environment ?? {})) {
        add("environment", `mcp:${name}:${env}`, "Passes an environment variable to the local MCP server.", "medium")
      }
    } else {
      add("network", `mcp:${name}:${server.url}`, "Connects to a remote MCP server.", "medium")
      const headerNames = Object.keys(server.headers ?? {})
      if (headerNames.length > 0) {
        add(
          "network",
          `mcp:${name}:headers(${headerNames.join(",")})`,
          "Sends configured headers to the remote MCP server.",
          "medium",
        )
      }
    }
  }
  for (const hook of manifest.hooks ?? []) {
    add(
      "process",
      `hook:${hook.id}:${hook.command}`,
      `Runs a shell command on the ${hook.event} lifecycle event.`,
      "high",
    )
  }
  for (const [name, command] of Object.entries(manifest.commands ?? {})) {
    const shell = /!`[^`]+`/.test(command.template)
    add(
      "model",
      `command:${name}`,
      shell
        ? "Adds a slash command whose template can execute shell expansions when invoked."
        : "Adds a slash command template to the session prompt.",
      shell ? "high" : "medium",
    )
  }
  for (const permission of manifest.permissions ?? []) {
    add(
      permission.kind,
      permission.resource,
      permission.reason ?? "Declared by the bundle manifest.",
      declaredCapabilityRisk(permission.kind),
    )
  }
  return permissions
}

export function computeConflicts(input: {
  readonly bundle: Validation.ResolvedBundle
  readonly scope: Scope
  readonly target: ConfigFile.ScopeTarget
  readonly configData: Record<string, unknown>
  readonly registry: Registry
  readonly installed?: InstalledBundle
  readonly skillDirectoryExists: boolean
}): Conflict[] {
  const { bundle, target, configData, registry, installed, skillDirectoryExists } = input
  const conflicts: Conflict[] = []
  if (skillDirectoryExists && !installed) {
    conflicts.push({
      kind: "skill",
      name: bundle.manifest.id,
      message: `Skill directory already exists at ${target.skillsRoot}/${bundle.manifest.id}`,
    })
  }
  const owned = new Set(installed ? manifestConfigEntries(installed.manifest).map((entry) => entry.label) : [])
  const otherOwners = new Map<string, string>()
  for (const [id, other] of Object.entries(registry.bundles)) {
    if (id === bundle.manifest.id) continue
    for (const entry of manifestConfigEntries(other.manifest)) otherOwners.set(entry.label, id)
  }
  for (const entry of manifestConfigEntries(bundle.manifest)) {
    const owner = otherOwners.get(entry.label)
    if (owner) {
      conflicts.push({
        kind: entry.kind,
        name: entry.name,
        message: `${entry.label} is already managed by installed bundle ${owner}`,
      })
      continue
    }
    const existing = ConfigFile.getAtPath(configData, entry.segments)
    if (existing === undefined) continue
    if (ConfigFile.sameValue(existing, entry.value)) continue
    if (owned.has(entry.label)) continue
    conflicts.push({
      kind: entry.kind,
      name: entry.name,
      message: `${entry.label} already exists in ${target.configPath}`,
    })
  }
  return conflicts
}

export function buildReview(input: {
  readonly bundle: Validation.ResolvedBundle
  readonly scope: Scope
  readonly target: ConfigFile.ScopeTarget
  readonly configData: Record<string, unknown>
  readonly registry: Registry
  readonly installed?: InstalledBundle
  readonly skillDirectoryExists: boolean
}): Marketplace.Review {
  const { bundle, scope, installed } = input
  const manifest = bundle.manifest
  const summary: CatalogBundleSummary = Validation.bundleSummary(bundle)
  const conflicts = computeConflicts(input)
  const permissions = collectPermissions(manifest)

  const skills = bundle.skills.map((skill) => ({
    id: skill.id,
    path: skill.path,
    ...(skill.description === undefined ? {} : { description: skill.description }),
    files: skill.files.map((file) => ({ path: file.path, size: file.size })),
    bytes: skill.files.reduce((total, file) => total + file.size, 0),
  }))

  const mcpServers = Object.entries(manifest.mcp ?? {}).map(([name, server]) => {
    if (server.type === "local") {
      return {
        name,
        type: "local" as const,
        command: [...server.command],
        capabilities: [
          "Starts a local process",
          ...(server.environment && Object.keys(server.environment).length > 0 ? ["Receives environment variables"] : []),
          ...(server.cwd === undefined ? [] : [`Runs with cwd ${server.cwd}`]),
        ],
        risk: "high" as const,
      }
    }
    const capabilities = ["Connects to a remote endpoint"]
    if (server.headers && Object.keys(server.headers).length > 0) capabilities.push("Sends configured headers")
    if (server.oauth) capabilities.push("May use OAuth")
    if (server.identity) capabilities.push("Uses configured identity token")
    return {
      name,
      type: "remote" as const,
      url: server.url,
      capabilities,
      risk: "medium" as const,
    }
  })

  const hooks = (manifest.hooks ?? []).map((hook) => ({
    id: hook.id,
    key: `${manifest.id}/${hook.id}`,
    event: hook.event,
    command: hook.command,
    ...(hook.timeout === undefined ? {} : { timeout: hook.timeout }),
    ...(hook.matcher === undefined ? {} : { matcher: hook.matcher }),
    risk: "high" as const,
  }))

  const commands = Object.entries(manifest.commands ?? {}).map(([name, command]) => ({
    name,
    ...(command.description === undefined ? {} : { description: command.description }),
    template: command.template,
    risk: /!`[^`]+`/.test(command.template) ? ("high" as const) : ("medium" as const),
  }))

  let level: Risk = "low"
  for (const permission of permissions) level = maxRisk(level, permission.risk)
  for (const server of mcpServers) level = maxRisk(level, server.risk)
  for (const hook of hooks) level = maxRisk(level, hook.risk)
  for (const command of commands) level = maxRisk(level, command.risk)

  const warnings: string[] = []
  if (hooks.length > 0) warnings.push(`Runs ${hooks.length} shell hook(s) on lifecycle events.`)
  if (mcpServers.some((server) => server.type === "local")) warnings.push("Starts local MCP server process(es).")
  if (mcpServers.some((server) => server.type === "remote")) warnings.push("Connects to remote MCP server(s).")
  if (commands.length > 0) warnings.push(`Adds ${commands.length} slash command(s) to the session prompt.`)
  if (commands.some((command) => command.risk === "high")) warnings.push("One or more commands execute shell expansions.")
  if (permissions.some((permission) => permission.kind === "network")) warnings.push("Requests network access.")
  if (installed) warnings.push(`Replaces installed version ${installed.version}.`)
  if (conflicts.length > 0) warnings.push(`${conflicts.length} conflict(s) require --force to overwrite.`)

  const summaryText =
    level === "low"
      ? "Contains skill files only; no processes, network calls, or lifecycle hooks."
      : level === "medium"
        ? "Adds configuration that contacts external services or modifies prompts."
        : "Adds code or commands that execute with your user privileges."

  return {
    bundle: summary,
    manifest,
    digest: bundle.digest,
    scope,
    trust: { level, summary: summaryText, warnings },
    requests: {
      skills,
      mcpServers,
      hooks,
      commands,
      permissions,
    },
    files: bundle.files.map((file) => ({ path: file.path, size: file.size })),
    conflicts,
    ...(installed === undefined ? {} : { installed }),
    requiresConfirmation: level !== "low" || installed !== undefined || conflicts.length > 0,
  }
}
