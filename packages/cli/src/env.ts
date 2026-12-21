import { isAnvil } from "@opencode/util/profile"
import { Config } from "effect"

// Every environment variable the CLI reads, in one place. Consumers yield
// these instead of touching process.env so the full surface stays visible,
// typed, and redacted where secret.

// The opencode server password: sent by clients connecting to an explicit
// --server, and adopted by a manually run or standalone server. The legacy
// name is still honored.
export const passwordName = isAnvil ? "ANVIL_PASSWORD" : "OPENCODE_PASSWORD"
export const password = (
  isAnvil
    ? Config.Redacted(passwordName)
    : Config.Redacted(passwordName).pipe(Config.orElse(() => Config.Redacted("OPENCODE_SERVER_PASSWORD")))
).pipe(Config.withDefault(undefined))

export function session() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !["ANVIL_PASSWORD", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"].includes(entry[0]),
    ),
  )
}

export * as Env from "./env"
