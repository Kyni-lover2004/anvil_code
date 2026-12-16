export * as MarketplaceTool from "./marketplace.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Marketplace } from "@opencode/schema/marketplace"
import { Effect, Schema } from "effect"
import { Permission } from "../../permission.js"
import { MarketplaceService } from "../../marketplace/service.js"

const SourceInput = Schema.Struct({
  source: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Marketplace catalog source: local directory, catalog JSON file, or HTTP(S) URL (HTTP for loopback only).",
  }),
})

const CatalogOutput = Schema.Struct({ catalog: Marketplace.Catalog })
const InstalledInput = Schema.Struct({
  scope: Marketplace.Scope.pipe(Schema.optional).annotate({
    description: "Restrict to user or project scope. Omit for both.",
  }),
})
const InstalledOutput = Schema.Struct({ bundles: Schema.Array(Marketplace.InstalledBundle) })

const describeError = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "object" && error && "message" in error ? String(error.message) : String(error)

const failure = (prefix: string, error: unknown) =>
  new ToolFailure({ message: `${prefix}: ${describeError(error)}`, error })

export const Plugin = {
  id: "opencode.tool.marketplace",
  effect: Effect.fn("MarketplaceTool.Plugin")(function* (ctx: Context) {
    const marketplace = yield* MarketplaceService.Service
    const permission = yield* Permission.Service

    yield* ctx.tool.transform((editor) => {
      editor.namespace({
        name: "marketplace",
        description:
          "Browse plugin, skill, MCP server, hook, and command bundles from a catalog source; review their requested permissions and file changes before installing; install, list, and uninstall bundles in user or project scope.",
      })
      editor.add({
        name: "catalog",
        description: "List bundles in a marketplace catalog source with versions, digests, and component counts.",
        input: SourceInput,
        output: CatalogOutput,
        options: { namespace: "marketplace", codemode: { idempotent: true } },
        execute: (input) =>
          marketplace.catalog(input.source).pipe(
            Effect.map((catalog) => ({
              output: { catalog },
              content: [
                `${catalog.bundles.length} bundle(s) in ${catalog.source}:`,
                ...catalog.bundles.map(
                  (bundle) =>
                    `- ${bundle.id}@${bundle.version}: ${bundle.name} — ${bundle.counts.skills} skill(s), ${bundle.counts.mcpServers} MCP, ${bundle.counts.hooks} hook(s), ${bundle.counts.commands} command(s), digest ${bundle.digest}`,
                ),
              ].join("\n"),
            })),
            Effect.mapError((error) => failure("Unable to list marketplace catalog", error)),
          ),
      })
      editor.add({
        name: "review",
        description:
          "Review a bundle before installing: shows requested skills, MCP servers, lifecycle hooks, commands, permissions, trust level, conflicts, and the digest needed to install.",
        input: Marketplace.ReviewInput,
        output: Marketplace.Review,
        options: { namespace: "marketplace", codemode: { idempotent: true } },
        execute: (input) =>
          marketplace.review(input).pipe(
            Effect.map((review) => ({
              output: review,
              content: [
                `Bundle ${review.bundle.id}@${review.bundle.version} (${review.scope} scope): trust ${review.trust.level} — ${review.trust.summary}`,
                `Digest: ${review.digest}`,
                `Requests: ${review.requests.skills.length} skill(s), ${review.requests.mcpServers.length} MCP server(s), ${review.requests.hooks.length} hook(s), ${review.requests.commands.length} command(s), ${review.requests.permissions.length} permission(s)`,
                ...review.trust.warnings.map((warning) => `Warning: ${warning}`),
                ...review.conflicts.map((conflict) => `Conflict [${conflict.kind}] ${conflict.name}: ${conflict.message}`),
                review.requiresConfirmation
                  ? "User confirmation is recommended before install."
                  : "Low risk: skill files only.",
              ].join("\n"),
            })),
            Effect.mapError((error) => failure("Unable to review marketplace bundle", error)),
          ),
      })
      editor.add({
        name: "install",
        description:
          "Install a reviewed marketplace bundle at the digest returned by marketplace_review. Fails closed if the catalog digest changed or config conflicts unless force is true.",
        input: Marketplace.InstallInput,
        output: Marketplace.InstallResult,
        options: { namespace: "marketplace", permission: "edit", codemode: { idempotent: false } },
        execute: (input, context) =>
          Effect.gen(function* () {
            const resource = `marketplace:${input.source}:${input.bundleID}`
            yield* permission.assert({
              action: "edit",
              resources: [resource],
              save: [resource],
              ...Permission.invocation(context),
            })
            const result = yield* marketplace.install(input).pipe(
              Effect.mapError((error) => failure("Unable to install marketplace bundle", error)),
            )
            return {
              output: result,
              content: [
                `Installed ${result.installed.id}@${result.installed.version} (${result.installed.scope} scope).`,
                `Config: ${result.configPath} (changed: ${result.configChanged})`,
                ...(result.skillsDirectory ? [`Skills: ${result.skillsDirectory}`] : []),
              ].join("\n"),
            }
          }).pipe(
            Effect.mapError((error) =>
              error instanceof ToolFailure ? error : new ToolFailure({ message: describeError(error), error }),
            ),
          ),
      })
      editor.add({
        name: "uninstall",
        description:
          "Uninstall a marketplace bundle, removing its skill files and only the config keys it still owns; user-modified config values are preserved.",
        input: Marketplace.UninstallInput,
        output: Marketplace.UninstallResult,
        options: { namespace: "marketplace", permission: "edit", codemode: { idempotent: false } },
        execute: (input, context) =>
          Effect.gen(function* () {
            const resource = `marketplace:${input.scope ?? "auto"}:${input.bundleID}`
            yield* permission.assert({
              action: "edit",
              resources: [resource],
              save: [resource],
              ...Permission.invocation(context),
            })
            const result = yield* marketplace.uninstall(input).pipe(
              Effect.mapError((error) => failure("Unable to uninstall marketplace bundle", error)),
            )
            return {
              output: result,
              content: [
                `Uninstalled ${result.bundleID} (${result.scope} scope).`,
                `Removed config keys: ${result.removedConfigKeys.length ? result.removedConfigKeys.join(", ") : "none"}`,
                `Preserved modified keys: ${result.preservedConfigKeys.length ? result.preservedConfigKeys.join(", ") : "none"}`,
                `Removed skills: ${result.removedSkills}`,
              ].join("\n"),
            }
          }).pipe(
            Effect.mapError((error) =>
              error instanceof ToolFailure ? error : new ToolFailure({ message: describeError(error), error }),
            ),
          ),
      })
      editor.add({
        name: "installed",
        description: "List installed marketplace bundles in user and/or project scope.",
        input: InstalledInput,
        output: InstalledOutput,
        options: { namespace: "marketplace", codemode: { idempotent: true } },
        execute: (input) =>
          marketplace.installed(input.scope).pipe(
            Effect.map((bundles) => ({
              output: { bundles },
              content:
                bundles.length === 0
                  ? "No marketplace bundles installed."
                  : bundles.map((bundle) => `- ${bundle.id}@${bundle.version} (${bundle.scope} scope)`).join("\n"),
            })),
            Effect.mapError((error) => failure("Unable to list installed marketplace bundles", error)),
          ),
      })
    })
  }),
}
