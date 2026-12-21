import { projectDirectory } from "@opencode/util/profile"
import { randomUUID } from "crypto"
import path from "path"
import { Effect, Schema, Semaphore } from "effect"
import type { FSUtil } from "@opencode/util/fs-util"

/** Explicit bounds for both project and user memory stores. */
export const Limits = {
  maxEntries: 100,
  maxEntryBytes: 1_024,
  maxStoreBytes: 24 * 1024,
  maxArchives: 5,
  maxSkillBytes: 32 * 1024,
  maxCompatibilityFileBytes: 128 * 1024,
  maxCompatibilityTotalBytes: 256 * 1024,
  maxSkillDescriptionBytes: 500,
  maxSkillNameLength: 64,
} as const

export type Scope = "project" | "user"

export interface Roots {
  readonly projectDirectory: string
  readonly configDirectory: string
  readonly home: string
}

export interface Store {
  readonly scope: Scope
  readonly directory: string
  readonly file: string
  readonly archiveDirectory: string
}

export type Validated<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string }

export class ValidationError extends Schema.TaggedError<ValidationError>()("Memory.ValidationError", {
  message: Schema.String,
}) {}

export class StorageError extends Schema.TaggedError<StorageError>()("Memory.StorageError", {
  operation: Schema.String,
  path: Schema.String,
  message: Schema.String,
}) {
  override get message(): string {
    return `Memory ${this.operation} failed for ${this.path}: ${this.message}`
  }
}

export class CorruptError extends Schema.TaggedError<CorruptError>()("Memory.CorruptError", {
  path: Schema.String,
  message: Schema.String,
}) {
  override get message(): string {
    return `Invalid memory file ${this.path}: ${this.message}`
  }
}

export type Error = ValidationError | StorageError | CorruptError
export type StoreError = StorageError | CorruptError

export function storeFor(scope: Scope, roots: Pick<Roots, "projectDirectory" | "configDirectory">): Store {
  const directory =
    scope === "project"
      ? path.join(roots.projectDirectory, projectDirectory, "memory")
      : path.join(roots.configDirectory, "memory")
  return {
    scope,
    directory,
    file: path.join(directory, "MEMORY.md"),
    archiveDirectory: path.join(directory, "archive"),
  }
}

export function skillPath(scope: Scope, roots: Pick<Roots, "projectDirectory" | "configDirectory">, name: string) {
  const base =
    scope === "project"
      ? path.join(roots.projectDirectory, projectDirectory, "skills")
      : path.join(roots.configDirectory, "skills")
  return path.join(base, name, "SKILL.md")
}

export function normalizeEntry(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

export function entryKey(text: string) {
  return normalizeEntry(text).toLowerCase()
}

const controlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

export function validateEntry(text: string): Validated<string> {
  const value = normalizeEntry(text)
  if (!value) return { ok: false, message: "Memory entry is empty" }
  if (controlCharacters.test(value)) return { ok: false, message: "Memory entry contains control characters" }
  const bytes = Buffer.byteLength(value, "utf8")
  if (bytes > Limits.maxEntryBytes)
    return { ok: false, message: `Memory entry is ${bytes} bytes; the limit is ${Limits.maxEntryBytes} bytes` }
  return { ok: true, value }
}

export const Header = "# Memory"

export function parseStore(content: string): Validated<ReadonlyArray<string>> {
  const entries: string[] = []
  let header = false
  for (const raw of content.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim()
    if (!line) continue
    if (!header && line === Header) {
      header = true
      continue
    }
    if (!header) return { ok: false, message: `expected the first line to be "${Header}"` }
    if (!line.startsWith("- ")) return { ok: false, message: `expected a "- " entry, found ${JSON.stringify(line.slice(0, 80))}` }
    const validated = validateEntry(line.slice(2))
    if (!validated.ok) return validated
    entries.push(validated.value)
  }
  return { ok: true, value: entries }
}

export function renderStore(entries: ReadonlyArray<string>) {
  if (entries.length === 0) return `${Header}\n`
  return [Header, "", ...entries.map((entry) => `- ${entry}`), ""].join("\n")
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const storageError = (operation: string, target: string, error: unknown) =>
  new StorageError({ operation, path: target, message: message(error) })

const locks = new Map<string, Semaphore.Semaphore>()
const lockFor = (key: string) => {
  const existing = locks.get(key)
  if (existing) return existing
  const created = Semaphore.makeUnsafe(1)
  locks.set(key, created)
  return created
}

export const writeAtomicText = Effect.fn("Memory.writeAtomicText")(function* (
  fs: FSUtil.Interface,
  target: string,
  content: string,
) {
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`)
  yield* fs.ensureDir(path.dirname(target)).pipe(
    Effect.andThen(fs.writeWithDirs(temporary, content, 0o600)),
    Effect.andThen(fs.rename(temporary, target)),
    Effect.ensuring(fs.remove(temporary, { recursive: true, force: true }).pipe(Effect.ignore)),
    Effect.mapError((error) => storageError("write", target, error)),
  )
})

export const readStore = Effect.fn("Memory.readStore")(function* (fs: FSUtil.Interface, store: Store) {
  const content = yield* fs.readFileStringSafe(store.file).pipe(
    Effect.mapError((error) => storageError("read", store.file, error)),
  )
  if (content === undefined) return { entries: [] as ReadonlyArray<string>, exists: false }
  const bytes = Buffer.byteLength(content, "utf8")
  if (bytes > Limits.maxStoreBytes)
    return yield* new CorruptError({
      path: store.file,
      message: `file is ${bytes} bytes; the limit is ${Limits.maxStoreBytes} bytes`,
    })
  const parsed = parseStore(content)
  if (!parsed.ok) return yield* new CorruptError({ path: store.file, message: parsed.message })
  return { entries: parsed.value, exists: true }
})

function fits(entries: ReadonlyArray<string>) {
  return entries.length <= Limits.maxEntries && Buffer.byteLength(renderStore(entries), "utf8") <= Limits.maxStoreBytes
}

function renderArchive(source: string, timestamp: number, entries: ReadonlyArray<string>) {
  return [
    "# Archived memory",
    "",
    `Archived from: ${source}`,
    `Archived at: ${new Date(timestamp).toISOString()}`,
    "",
    ...entries.map((entry) => `- ${entry}`),
    "",
  ].join("\n")
}

const pruneArchives = (fs: FSUtil.Interface, directory: string) =>
  Effect.gen(function* () {
    const names = yield* fs.readDirectory(directory)
    const archives = names
      .filter((name) => name.startsWith("MEMORY-") && name.endsWith(".md"))
      .toSorted((a, b) => a.localeCompare(b))
    const excess = archives.slice(0, Math.max(0, archives.length - Limits.maxArchives))
    yield* Effect.forEach(excess, (name) => fs.remove(path.join(directory, name), { force: true }), {
      discard: true,
    })
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("failed to prune memory archives", { directory, cause }).pipe(Effect.asVoid),
    ),
  )

const writeStoreLocked = Effect.fn("Memory.writeStore")(function* (
  fs: FSUtil.Interface,
  store: Store,
  entries: ReadonlyArray<string>,
  options?: { readonly now?: number },
) {
  const current = [...entries]
  const rotated: string[] = []
  while (!fits(current) && current.length > 1) rotated.push(current.shift()!)
  if (!fits(current)) {
    return yield* new ValidationError({ message: "A single memory entry exceeds the store size limit" })
  }
  let archivePath: string | undefined
  if (rotated.length > 0) {
    const now = options?.now ?? Date.now()
    yield* fs.ensureDir(store.archiveDirectory).pipe(
      Effect.mapError((error) => storageError("archive", store.archiveDirectory, error)),
    )
    const name = `MEMORY-${String(now).padStart(13, "0")}-${randomUUID().slice(0, 8)}.md`
    archivePath = path.join(store.archiveDirectory, name)
    yield* writeAtomicText(fs, archivePath, renderArchive(store.file, now, rotated))
  }
  yield* writeAtomicText(fs, store.file, renderStore(current))
  if (rotated.length > 0) yield* pruneArchives(fs, store.archiveDirectory)
  return { entries: current, rotated, ...(archivePath === undefined ? {} : { archivePath }) }
})

export interface AddResult {
  readonly status: "added" | "deduped"
  readonly entry: string
  readonly path: string
  readonly entries: number
  readonly rotated: number
  readonly archivePath?: string
}

export const addEntry = Effect.fn("Memory.addEntry")(function* (
  fs: FSUtil.Interface,
  store: Store,
  text: string,
  options?: { readonly now?: number },
) {
  const validated = validateEntry(text)
  if (!validated.ok) return yield* new ValidationError({ message: validated.message })
  const value = validated.value
  return yield* lockFor(store.file).withPermit(
    Effect.gen(function* () {
      const existing = yield* readStore(fs, store)
      const key = entryKey(value)
      const index = existing.entries.findIndex((entry) => entryKey(entry) === key)
      if (index !== -1) {
        const entries = existing.entries.filter((_, current) => current !== index)
        entries.push(value)
        if (index === existing.entries.length - 1 && existing.entries[index] === value) {
          return {
            status: "deduped" as const,
            entry: value,
            path: store.file,
            entries: existing.entries.length,
            rotated: 0,
          }
        }
        const written = yield* writeStoreLocked(fs, store, entries, options)
        return {
          status: "deduped" as const,
          entry: value,
          path: store.file,
          entries: written.entries.length,
          rotated: written.rotated.length,
          ...(written.archivePath === undefined ? {} : { archivePath: written.archivePath }),
        }
      }
      const written = yield* writeStoreLocked(fs, store, [...existing.entries, value], options)
      return {
        status: "added" as const,
        entry: value,
        path: store.file,
        entries: written.entries.length,
        rotated: written.rotated.length,
        ...(written.archivePath === undefined ? {} : { archivePath: written.archivePath }),
      }
    }),
  )
})

export interface RemoveResult {
  readonly status: "removed" | "missing"
  readonly path: string
  readonly entries: number
}

export const removeEntry = Effect.fn("Memory.removeEntry")(function* (
  fs: FSUtil.Interface,
  store: Store,
  text: string,
) {
  const key = entryKey(text)
  if (!key) return yield* new ValidationError({ message: "Memory entry is empty" })
  return yield* lockFor(store.file).withPermit(
    Effect.gen(function* () {
      const existing = yield* readStore(fs, store)
      const index = existing.entries.findIndex((entry) => entryKey(entry) === key)
      if (index === -1 && !existing.exists)
        return { status: "missing" as const, path: store.file, entries: existing.entries.length }
      if (index === -1)
        return { status: "missing" as const, path: store.file, entries: existing.entries.length }
      const next = existing.entries.filter((_, current) => current !== index)
      const written = yield* writeStoreLocked(fs, store, next)
      return { status: "removed" as const, path: store.file, entries: written.entries.length }
    }),
  )
})

export interface SkillDraft {
  readonly name: string
  readonly description: string
  readonly content: string
}

export function validateSkill(draft: SkillDraft): Validated<SkillDraft> {
  const name = draft.name.trim()
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > Limits.maxSkillNameLength)
    return {
      ok: false,
      message: `Skill name must be kebab-case (a-z, 0-9, single hyphens) and at most ${Limits.maxSkillNameLength} characters`,
    }
  const description = normalizeEntry(draft.description)
  if (!description) return { ok: false, message: "Skill description is empty" }
  if (controlCharacters.test(description))
    return { ok: false, message: "Skill description contains control characters" }
  const descriptionBytes = Buffer.byteLength(description, "utf8")
  if (descriptionBytes > Limits.maxSkillDescriptionBytes)
    return {
      ok: false,
      message: `Skill description is ${descriptionBytes} bytes; the limit is ${Limits.maxSkillDescriptionBytes} bytes`,
    }
  const content = draft.content.trim()
  if (!content) return { ok: false, message: "Skill content is empty" }
  if (content.includes("\0")) return { ok: false, message: "Skill content contains a NUL byte" }
  const contentBytes = Buffer.byteLength(content, "utf8")
  if (contentBytes > Limits.maxSkillBytes)
    return {
      ok: false,
      message: `Skill content is ${contentBytes} bytes; the limit is ${Limits.maxSkillBytes} bytes`,
    }
  return { ok: true, value: { name, description, content } }
}

export function renderSkill(draft: SkillDraft) {
  return [
    "---",
    `name: ${JSON.stringify(draft.name)}`,
    `description: ${JSON.stringify(draft.description)}`,
    "---",
    "",
    draft.content,
    "",
  ].join("\n")
}

export interface WriteSkillInput {
  readonly scope: Scope
  readonly roots: Pick<Roots, "projectDirectory" | "configDirectory">
  readonly skill: SkillDraft
}

export interface WriteSkillResult {
  readonly path: string
  readonly content: string
  readonly overwritten: boolean
  readonly changed: boolean
}

export const writeSkill = Effect.fn("Memory.writeSkill")(function* (fs: FSUtil.Interface, input: WriteSkillInput) {
  const validated = validateSkill(input.skill)
  if (!validated.ok) return yield* new ValidationError({ message: validated.message })
  const draft = validated.value
  const target = skillPath(input.scope, input.roots, draft.name)
  const content = renderSkill(draft)
  return yield* lockFor(target).withPermit(
    Effect.gen(function* () {
      const existing = yield* fs.readFileStringSafe(target).pipe(
        Effect.mapError((error) => storageError("read", target, error)),
      )
      if (existing === content) {
        return { path: target, content, overwritten: true, changed: false } satisfies WriteSkillResult
      }
      yield* writeAtomicText(fs, target, content)
      return { path: target, content, overwritten: existing !== undefined, changed: true } satisfies WriteSkillResult
    }),
  )
})
