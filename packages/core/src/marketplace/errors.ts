export * as MarketplaceErrors from "./errors.js"

import { Schema } from "effect"

export class CatalogError extends Schema.TaggedError<CatalogError>()("Marketplace.CatalogError", {
  message: Schema.String,
  source: Schema.optional(Schema.String),
}) {}

export class InvalidBundleError extends Schema.TaggedError<InvalidBundleError>()("Marketplace.InvalidBundleError", {
  message: Schema.String,
  bundleID: Schema.optional(Schema.String),
}) {}

export class BundleNotFoundError extends Schema.TaggedError<BundleNotFoundError>()("Marketplace.BundleNotFoundError", {
  bundleID: Schema.String,
  source: Schema.optional(Schema.String),
}) {
  override get message() {
    return `Bundle not found: ${this.bundleID}${this.source ? ` in ${this.source}` : ""}`
  }
}

export class ConflictError extends Schema.TaggedError<ConflictError>()("Marketplace.ConflictError", {
  message: Schema.String,
  bundleID: Schema.optional(Schema.String),
  conflicts: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      name: Schema.String,
      message: Schema.String,
    }),
  ).pipe(Schema.optional),
}) {}

export class NotInstalledError extends Schema.TaggedError<NotInstalledError>()("Marketplace.NotInstalledError", {
  bundleID: Schema.String,
  scope: Schema.optional(Schema.String),
}) {
  override get message() {
    return `Bundle is not installed: ${this.bundleID}${this.scope ? ` (${this.scope})` : ""}`
  }
}

export class ReviewRequiredError extends Schema.TaggedError<ReviewRequiredError>()("Marketplace.ReviewRequiredError", {
  message: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export class ConfigError extends Schema.TaggedError<ConfigError>()("Marketplace.ConfigError", {
  message: Schema.String,
  path: Schema.optional(Schema.String),
}) {}

export class OperationError extends Schema.TaggedError<OperationError>()("Marketplace.OperationError", {
  message: Schema.String,
  path: Schema.optional(Schema.String),
}) {}

export type Error =
  | CatalogError
  | InvalidBundleError
  | BundleNotFoundError
  | ConflictError
  | NotInstalledError
  | ReviewRequiredError
  | ConfigError
  | OperationError
