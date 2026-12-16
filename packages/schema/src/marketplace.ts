export * as Marketplace from "./marketplace.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { ConfigHook } from "./config/hooks.js"
import { ConfigCommand } from "./config/command.js"
import { Mcp } from "./mcp.js"

const SafeNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const BundleIDPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/
const VersionPattern = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/

export const Scope = Schema.Literals(["user", "project"]).annotate({
  identifier: "Marketplace.Scope",
  description: "Where a bundle is installed: the user-wide config and skills directory, or the current project.",
})
export type Scope = typeof Scope.Type

export const BundleID = Schema.String.check(Schema.isPattern(BundleIDPattern)).annotate({
  identifier: "Marketplace.BundleID",
  description: "Bundle identifier: lowercase letters, digits, dots, underscores, or hyphens.",
})
export type BundleID = typeof BundleID.Type

export const SafeName = Schema.String.check(Schema.isPattern(SafeNamePattern)).annotate({
  identifier: "Marketplace.SafeName",
  description: "Name made of letters, digits, dots, underscores, or hyphens, starting with a letter or digit.",
})
export type SafeName = typeof SafeName.Type

export const Version = Schema.String.check(Schema.isPattern(VersionPattern)).annotate({
  identifier: "Marketplace.Version",
})

export const SkillRef = Schema.Struct({
  id: SafeName.annotate({ description: "Skill directory ID." }),
  path: Schema.String.pipe(optional).annotate({
    description: "Directory relative to the bundle root holding SKILL.md. Defaults to skills/<id>.",
  }),
  description: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.SkillRef" })
export type SkillRef = typeof SkillRef.Type

export const HookEntry = Schema.Struct({
  id: SafeName,
  event: ConfigHook.Event,
  command: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(8192)),
  timeout: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 600000 })).pipe(optional),
  matcher: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.HookEntry" })
export type HookEntry = typeof HookEntry.Type

export const DeclaredCapability = Schema.Struct({
  kind: Schema.Literals(["network", "filesystem", "process", "environment", "model"]),
  resource: Schema.String.check(Schema.isMaxLength(1024)),
  reason: Schema.String.check(Schema.isMaxLength(1024)).pipe(optional),
}).annotate({ identifier: "Marketplace.DeclaredCapability" })
export type DeclaredCapability = typeof DeclaredCapability.Type

export const BundleManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1).pipe(optional).annotate({
    description: "Manifest format version. Only version 1 is supported.",
  }),
  id: BundleID,
  name: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(120)),
  version: Version,
  description: Schema.String.check(Schema.isMaxLength(4000)).pipe(optional),
  author: Schema.String.check(Schema.isMaxLength(200)).pipe(optional),
  homepage: Schema.String.check(Schema.isMaxLength(2048)).pipe(optional),
  tags: Schema.Array(Schema.String.check(Schema.isMaxLength(64))).pipe(optional),
  skills: Schema.Array(SkillRef).pipe(optional),
  mcp: Schema.Record(SafeName, Mcp.ServerConfig).pipe(optional),
  hooks: Schema.Array(HookEntry).pipe(optional),
  commands: Schema.Record(SafeName, ConfigCommand.Info).pipe(optional),
  permissions: Schema.Array(DeclaredCapability).pipe(optional),
}).annotate({ identifier: "Marketplace.BundleManifest" })
export type BundleManifest = typeof BundleManifest.Type

export const CatalogEntry = Schema.Struct({
  manifest: BundleManifest,
  files: Schema.Record(Schema.String, Schema.String).pipe(optional).annotate({
    description: "Inline bundle files keyed by path relative to the bundle root. Used by remote and file catalogs.",
  }),
  directory: Schema.String.pipe(optional).annotate({
    description: "Local bundle directory relative to the catalog file. Local catalog files only.",
  }),
}).annotate({ identifier: "Marketplace.CatalogEntry" })
export type CatalogEntry = typeof CatalogEntry.Type

export const CatalogFile = Schema.Struct({
  schemaVersion: Schema.Literal(1).pipe(optional),
  name: Schema.String.pipe(optional),
  bundles: Schema.Array(CatalogEntry),
}).annotate({ identifier: "Marketplace.CatalogFile" })
export type CatalogFile = typeof CatalogFile.Type

export const CatalogBundleSummary = Schema.Struct({
  id: BundleID,
  name: Schema.String,
  version: Schema.String,
  description: Schema.String.pipe(optional),
  author: Schema.String.pipe(optional),
  tags: Schema.Array(Schema.String).pipe(optional),
  digest: Schema.String,
  counts: Schema.Struct({
    skills: Schema.Int,
    mcpServers: Schema.Int,
    hooks: Schema.Int,
    commands: Schema.Int,
  }),
}).annotate({ identifier: "Marketplace.CatalogBundleSummary" })
export type CatalogBundleSummary = typeof CatalogBundleSummary.Type

export const Catalog = Schema.Struct({
  source: Schema.String,
  name: Schema.String.pipe(optional),
  bundles: Schema.Array(CatalogBundleSummary),
}).annotate({ identifier: "Marketplace.Catalog" })
export type Catalog = typeof Catalog.Type

export const StoredFile = Schema.Struct({
  path: Schema.String.annotate({ description: "Path relative to the bundle's skills directory." }),
  size: Schema.Int,
  sha256: Schema.String,
}).annotate({ identifier: "Marketplace.StoredFile" })
export type StoredFile = typeof StoredFile.Type

export const InstalledBundle = Schema.Struct({
  id: BundleID,
  name: Schema.String,
  version: Schema.String,
  scope: Scope,
  source: Schema.String,
  digest: Schema.String,
  installedAt: Schema.Number,
  manifest: BundleManifest,
  configPath: Schema.String,
  skillsDirectory: Schema.String.pipe(optional),
  files: Schema.Array(StoredFile),
}).annotate({ identifier: "Marketplace.InstalledBundle" })
export type InstalledBundle = typeof InstalledBundle.Type

export const InstalledFile = Schema.Struct({ path: Schema.String, size: Schema.Int }).annotate({
  identifier: "Marketplace.InstalledFile",
})
export type InstalledFile = typeof InstalledFile.Type

export const Risk = Schema.Literals(["low", "medium", "high"])
export type Risk = typeof Risk.Type

export const RequestedPermission = Schema.Struct({
  kind: Schema.String,
  resource: Schema.String,
  reason: Schema.String,
  risk: Risk,
}).annotate({ identifier: "Marketplace.RequestedPermission" })
export type RequestedPermission = typeof RequestedPermission.Type

export const Review = Schema.Struct({
  bundle: CatalogBundleSummary,
  manifest: BundleManifest,
  digest: Schema.String,
  scope: Scope,
  trust: Schema.Struct({
    level: Risk,
    summary: Schema.String,
    warnings: Schema.Array(Schema.String),
  }),
  requests: Schema.Struct({
    skills: Schema.Array(
      Schema.Struct({
        id: SafeName,
        path: Schema.String,
        description: Schema.String.pipe(optional),
        files: Schema.Array(InstalledFile),
        bytes: Schema.Int,
      }),
    ),
    mcpServers: Schema.Array(
      Schema.Struct({
        name: SafeName,
        type: Schema.Literals(["local", "remote"]),
        command: Schema.Array(Schema.String).pipe(optional),
        url: Schema.String.pipe(optional),
        capabilities: Schema.Array(Schema.String),
        risk: Risk,
      }),
    ),
    hooks: Schema.Array(
      Schema.Struct({
        id: SafeName,
        key: Schema.String,
        event: ConfigHook.Event,
        command: Schema.String,
        timeout: Schema.Int.pipe(optional),
        matcher: Schema.String.pipe(optional),
        risk: Risk,
      }),
    ),
    commands: Schema.Array(
      Schema.Struct({
        name: SafeName,
        description: Schema.String.pipe(optional),
        template: Schema.String,
        risk: Risk,
      }),
    ),
    permissions: Schema.Array(RequestedPermission),
  }),
  files: Schema.Array(InstalledFile),
  conflicts: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["skill", "mcp", "hook", "command"]),
      name: Schema.String,
      message: Schema.String,
    }),
  ),
  installed: InstalledBundle.pipe(optional),
  requiresConfirmation: Schema.Boolean,
}).annotate({ identifier: "Marketplace.Review" })
export type Review = typeof Review.Type

export const ReviewInput = Schema.Struct({
  source: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Local catalog directory or file, or an HTTPS catalog URL (HTTP is allowed for loopback only).",
  }),
  bundleID: BundleID,
  scope: Scope.pipe(optional),
}).annotate({ identifier: "Marketplace.ReviewInput" })
export type ReviewInput = typeof ReviewInput.Type

export const InstallInput = Schema.Struct({
  source: Schema.String.check(Schema.isMinLength(1)),
  bundleID: BundleID,
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).annotate({
    description: "SHA-256 digest returned by the review. Install fails if the catalog bundle changed since review.",
  }),
  scope: Scope.pipe(optional),
  force: Schema.Boolean.pipe(optional).annotate({
    description: "Replace conflicting config keys or modified owned keys. Off by default.",
  }),
}).annotate({ identifier: "Marketplace.InstallInput" })
export type InstallInput = typeof InstallInput.Type

export const InstallResult = Schema.Struct({
  installed: InstalledBundle,
  configPath: Schema.String,
  skillsDirectory: Schema.String.pipe(optional),
  configChanged: Schema.Boolean,
}).annotate({ identifier: "Marketplace.InstallResult" })
export type InstallResult = typeof InstallResult.Type

export const UninstallInput = Schema.Struct({
  bundleID: BundleID,
  scope: Scope.pipe(optional),
}).annotate({ identifier: "Marketplace.UninstallInput" })
export type UninstallInput = typeof UninstallInput.Type

export const UninstallResult = Schema.Struct({
  bundleID: BundleID,
  scope: Scope,
  configPath: Schema.String,
  removedConfigKeys: Schema.Array(Schema.String),
  preservedConfigKeys: Schema.Array(Schema.String),
  removedSkills: Schema.Boolean,
}).annotate({ identifier: "Marketplace.UninstallResult" })
export type UninstallResult = typeof UninstallResult.Type
