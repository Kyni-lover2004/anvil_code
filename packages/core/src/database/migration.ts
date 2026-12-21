export * as DatabaseMigration from "./migration.js"

import { existsSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { EffectDrizzleSqlite } from "./drizzle.js"
import { migrations } from "./migration.gen.js"
import legacyCredentials from "./migration/20260805200742_import_legacy_credentials.js"
import schema from "./schema.gen.js"
import { Global } from "@opencode/util/global"

type Database = EffectDrizzleSqlite.EffectSQLiteDatabase & { readonly $client?: SqlClient.SqlClient }
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0]

type Declarative = {
  id: string
  foreignKeys?: boolean
  statements: ReadonlyArray<string>
}

export type Imperative = {
  id: string
  foreignKeys?: boolean
  up: (tx: Transaction) => Effect.Effect<void, unknown, Global.Service>
}

export type Migration = Declarative | Imperative

// Pure SQL migrations run their statements in order; imperative ones own their
// Effect. Both share the same transaction and foreign-key handling below.
export function execute(migration: Migration, tx: Transaction) {
  if ("statements" in migration)
    return Effect.gen(function* () {
      for (const statement of migration.statements) yield* tx.run(statement)
    })
  return migration.up(tx)
}

// Not serialized here: the Database layer holds a lock scoped to the database
// it is bootstrapping, since two instances over one file must not race.
export function apply(
  db: Database,
  options: { legacyCredentials: boolean; history?: string } = { legacyCredentials: true },
) {
  return Effect.gen(function* () {
    // OpenCode owns the unprefixed table namespace. Embedders sharing this
    // database may own underscore-prefixed tables, which bootstrap ignores.
    const tables = yield* db.all<{ name: string }>(
      sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 1) <> '_'`,
    )
    if (tables.some((table) => table.name === "session" || table.name === "session_v2"))
      return yield* applyOnly(db, migrations)
    if (tables.length > 0) return yield* Effect.die(new Error("Database is not empty and has no session table"))
    const started = Date.now()
    yield* Effect.logInfo("database schema bootstrap started", { migrations: migrations.length })
    const history =
      options.history && existsSync(options.history) ? pathToFileURL(options.history).href + "?mode=ro" : undefined
    const bootstrap = db.transaction((tx) =>
      Effect.gen(function* () {
        yield* schema.up(tx)
        if (history) yield* importHistory(tx)
        if (options.legacyCredentials) yield* execute(legacyCredentials, tx)
        yield* tx.run(
          sql`CREATE TABLE ${sql.identifier("migration")} (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)`,
        )
        yield* Effect.forEach(migrations, (migration) =>
          tx.run(
            sql`INSERT INTO ${sql.identifier("migration")} (id, time_completed) VALUES (${migration.id}, ${Date.now()})`,
          ),
        )
      }),
    )
    if (history) {
      yield* Effect.acquireUseRelease(
        db.run(sql`ATTACH DATABASE ${history} AS legacy`),
        () => bootstrap,
        () => db.run("DETACH DATABASE legacy").pipe(Effect.orDie),
      )
    } else yield* bootstrap
    yield* Effect.logInfo("database schema bootstrap completed", {
      migrations: migrations.length,
      durationMs: Date.now() - started,
    })
  })
}

export function applyOnly(db: Database, input: Migration[]) {
  return Effect.gen(function* () {
    yield* db.run(
      sql`CREATE TABLE IF NOT EXISTS ${sql.identifier("migration")} (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)`,
    )
    let completed = new Set(
      (yield* db.all<{ id: string }>(sql`SELECT id FROM ${sql.identifier("migration")}`)).map((row) => row.id),
    )
    if (completed.size === 0) {
      // Existing installs used Drizzle's migration journal. Seed the new
      // journal once so TypeScript migrations don't replay old SQL.
      if (
        yield* db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${"__drizzle_migrations"}`)
      ) {
        const named = (yield* db.all<{ name: string }>(
          sql`SELECT name FROM pragma_table_info('__drizzle_migrations')`,
        )).some((column) => column.name === "name")

        if (named) {
          yield* db.run(sql`
            INSERT OR IGNORE INTO ${sql.identifier("migration")} (id, time_completed)
            SELECT name, ${Date.now()}
            FROM ${sql.identifier("__drizzle_migrations")}
            WHERE name IS NOT NULL
          `)
        }

        if (!named) {
          const entries = yield* db.all<{ created_at: number; prefix: string | null }>(sql`
            SELECT created_at, strftime('%Y%m%d%H%M%S', created_at / 1000, 'unixepoch') AS prefix
            FROM ${sql.identifier("__drizzle_migrations")}
            WHERE created_at IS NOT NULL
          `)

          for (const entry of entries) {
            const migration = input.find((item) => item.id.startsWith(`${entry.prefix}_`))
            if (!migration) {
              return yield* Effect.die(
                new Error(`Legacy migration timestamp ${entry.created_at} does not match any known migration`),
              )
            }
            yield* db.run(sql`
              INSERT OR IGNORE INTO ${sql.identifier("migration")} (id, time_completed)
              VALUES (${migration.id}, ${Date.now()})
            `)
          }
        }
        completed = new Set(
          (yield* db.all<{ id: string }>(sql`SELECT id FROM ${sql.identifier("migration")}`)).map((row) => row.id),
        )
      }
    }

    for (const migration of input) {
      if (completed.has(migration.id)) continue
      const started = Date.now()
      yield* Effect.logInfo("database migration started", { migration: migration.id })
      const nativeTransactions = db.$client !== undefined && EffectDrizzleSqlite.managesTransactionsNatively(db.$client)
      const apply = db.transaction((tx) =>
        Effect.gen(function* () {
          // Durable Object SQLite rejects the foreign_keys toggle and commits any implicit turn transaction when
          // opening storage.transaction(...), so defer_foreign_keys must be enabled inside the transaction itself.
          // Note that defer_foreign_keys does not suppress ON DELETE CASCADE or SET NULL, so foreignKeys: false must
          // not be used to DROP TABLE a parent referenced by cascading foreign keys.
          if (migration.foreignKeys === false && nativeTransactions) {
            yield* tx.run(sql`PRAGMA defer_foreign_keys = ON`)
          }
          yield* execute(migration, tx)
          yield* tx.run(
            sql`INSERT INTO ${sql.identifier("migration")} (id, time_completed) VALUES (${migration.id}, ${Date.now()})`,
          )
        }),
      )
      const run =
        migration.foreignKeys !== false || nativeTransactions
          ? apply
          : Effect.gen(function* () {
              yield* db.run(sql`PRAGMA foreign_keys = OFF`)
              yield* apply.pipe(
                Effect.ensuring(Effect.asVoid(db.run(sql`PRAGMA foreign_keys = ON`)).pipe(Effect.orDie)),
              )
            })
      yield* run.pipe(
        Effect.tapError((error) =>
          Effect.logError("database migration failed", {
            migration: migration.id,
            durationMs: Date.now() - started,
            error,
          }),
        ),
      )
      yield* Effect.logInfo("database migration completed", {
        migration: migration.id,
        durationMs: Date.now() - started,
      })
    }
  })
}

// Only the initial schema transaction reads the old profile. The same snapshot includes committed
// WAL rows. A failed import rolls back the schema too, so the next launch can safely retry.
function importHistory(tx: Transaction) {
  return Effect.gen(function* () {
    const tables = new Set(
      (yield* tx.all<{ name: string }>(sql`SELECT name FROM legacy.sqlite_master WHERE type = 'table'`)).map(
        (row) => row.name,
      ),
    )
    if (tables.size === 0) return
    // A user with only stock V1 installed has never had an Anvil V2 profile.
    if (!tables.has("session_v2") && tables.has("session"))
      return yield* Effect.logWarning("V1-only OpenCode database left untouched. No Anvil V2 history to import.")
    if (!tables.has("session_v2") || !tables.has("project"))
      return yield* Effect.fail(new Error("Cannot import this legacy database. Expected Anvil session_v2 history."))
    // Never replay pending jobs, grants, tool state, credentials or project startup commands.
    const omit = new Set([
      "commands",
      "permission",
      "share_url",
      "time_busy",
      "time_compacting",
      "time_suspended",
      "resume_attempts",
      "owner_id",
    ])
    for (const table of [
      "project",
      "project_directory",
      "worktree",
      "session_v2",
      "session_message",
      "session_part",
      "blob",
      "blob_ref",
      "blob_v2",
      "blob_ref_v2",
      "event_sequence",
      "event",
    ]) {
      if (!tables.has(table)) continue
      const name = sql.identifier(table)
      const columns = yield* tx.all<{ name: string }>(sql`
        SELECT name FROM pragma_table_info(${table}, 'main')
        INTERSECT SELECT name FROM pragma_table_info(${table}, 'legacy')
      `)
      const fields = sql.join(
        columns.filter((row) => !omit.has(row.name)).map((row) => sql.identifier(row.name)),
        sql`, `,
      )
      const filter = historyFilter(table, tables)
      yield* tx.run(sql`INSERT INTO main.${name} (${fields}) SELECT ${fields} FROM legacy.${name} ${filter}`)
    }
  })
}

function historyFilter(table: string, tables: Set<string>) {
  if (table === "event" || table === "event_sequence")
    return sql`WHERE aggregate_id IN (SELECT id FROM main.session_v2)`
  // Leave orphaned payloads and files belonging only to transient tools behind.
  if (table === "blob" && tables.has("blob_ref")) return sql`WHERE hash IN (SELECT hash FROM legacy.blob_ref)`
  if (table === "blob_v2" && tables.has("blob_ref_v2")) return sql`WHERE id IN (SELECT blob_id FROM legacy.blob_ref_v2)`
  return sql.empty()
}
