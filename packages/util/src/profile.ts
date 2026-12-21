// The bundled CLI defines this at compile time. Never use a shell variable to select a profile.
declare const OPENCODE_CHANNEL: string
export const isAnvil = typeof OPENCODE_CHANNEL === "string" && OPENCODE_CHANNEL === "anvil"
export const appDirectory = isAnvil ? "anvil-code" : "opencode"
export const configBase = isAnvil ? "anvil" : "opencode"
export const projectDirectory = "." + configBase
export const configNames = [configBase + ".json", configBase + ".jsonc"]

export function configDirectory() {
  return isAnvil ? undefined : process.env.OPENCODE_CONFIG_DIR
}
