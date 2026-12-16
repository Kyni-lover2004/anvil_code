export * as MarketplaceService from "./service.js"

import path from "path"
import { Context, Effect, Layer } from "effect"
import { HttpClient } from "effect/http"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Marketplace } from "@opencode/schema/marketplace"
import type { InstalledBundle, Scope } from "@opencode/schema/marketplace"
import { Location } from "../location.js"
import {
  BundleNotFoundError,
  CatalogError,
  ConfigError,
  InvalidBundleError,
  OperationError,
} from "./errors.js"
import * as Catalog from "./catalog.js"
import * as ConfigFile from "./config-file.js"
import * as Install from "./install.js"
import * as Review from "./review.js"
import * as Validation from "./validation.js"

export type MarketplaceError =
  | CatalogError
  | InvalidBundleError
  | OperationError
  | ConfigError
  | BundleNotFoundError
  | import("./errors.js").ConflictError
  | import("./errors.js").NotInstalledError
  | import("./errors.js").ReviewRequiredError

export interface Interface {
  readonly catalog: (source: string) => Effect.Effect<Marketplace.Catalog, MarketplaceError>
  readonly review: (input: Marketplace.ReviewInput) => Effect.Effect<Marketplace.Review, MarketplaceError>
  readonly install: (input: Marketplace.InstallInput) => Effect.Effect<Marketplace.InstallResult, MarketplaceError>
  readonly uninstall: (input: Marketplace.UninstallInput) => Effect.Effect<Marketplace.UninstallResult, MarketplaceError>
  readonly installed: (scope?: Scope) => Effect.Effect<ReadonlyArray<InstalledBundle>, OperationError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Marketplace") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const http = yield* HttpClient.HttpClient

    const loadCatalog = (source: string) => Catalog.loadCatalog({ source, fs, global, location, http })
    const deps: Install.InstallDeps = { fs, global, location, loadCatalog }

    const catalog = Effect.fn("Marketplace.catalog")((source: string) =>
      loadCatalog(source).pipe(Effect.map((data) => data.catalog)),
    )

    const review = Effect.fn("Marketplace.review")(function* (input: Marketplace.ReviewInput) {
      const scope: Scope = input.scope ?? "user"
      const data = yield* loadCatalog(input.source)
      const bundle = data.bundles.get(input.bundleID)
      if (!bundle) {
        return yield* new BundleNotFoundError({ bundleID: input.bundleID, source: input.source })
      }
      const target = yield* ConfigFile.resolveTarget({ scope, location, global, fs })
      const config = yield* ConfigFile.readConfig(fs, target.configPath)
      const registry = (yield* ConfigFile.readRegistry(fs, target)).registry
      const installed = registry.bundles[bundle.manifest.id]
      const bundleDir = path.join(target.skillsRoot, bundle.manifest.id)
      const existing = yield* fs.lstat(bundleDir).pipe(
        Effect.map((info) => (info as { readonly type?: string }).type),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
        Effect.mapError(
          (cause) =>
            new OperationError({
              message: `Unable to inspect ${bundleDir}: ${Validation.errorText(cause)}`,
              path: bundleDir,
            }),
        ),
      )
      return Review.buildReview({
        bundle,
        scope,
        target,
        configData: config.data,
        registry,
        ...(installed === undefined ? {} : { installed }),
        skillDirectoryExists: existing !== undefined,
      })
    })

    return Service.of({
      catalog,
      review,
      install: (input) => Install.install({ deps, request: input }),
      uninstall: (input) => Install.uninstall({ deps, request: input }),
      installed: (scope) => Install.listInstalled({ deps, ...(scope === undefined ? {} : { scope }) }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Global.node, Location.node, httpClient],
})
