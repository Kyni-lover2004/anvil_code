import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { tmpdir } from "./fixture/tmpdir"

async function openProfile(filename: string, history: string) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* db.run("PRAGMA foreign_keys=ON")
      yield* DatabaseMigration.apply(db, { legacyCredentials: false, history })
      return yield* db.all<{ name: string }>("PRAGMA database_list")
    }).pipe(
      Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) })),
      Effect.provide(SqliteClient.layer({ filename })),
      Effect.scoped,
    ),
  )
}

test("Anvil snapshots live WAL history once without importing credentials, grants or pending work", async () => {
  await using tmp = await tmpdir()
  const source = path.join(tmp.path, "old # профиль.db")
  const target = path.join(tmp.path, "new.db")
  const db = new Database(source, { create: true })
  try {
    db.run("PRAGMA journal_mode=WAL")
    db.exec(`
      CREATE TABLE project(id, worktree, time_created, time_updated, sandboxes, commands);
      INSERT INTO project VALUES ('p', '/repo', 1, 2, '[]', 'old');
      CREATE TABLE session_v2(id, project_id, slug, directory, title, version, time_created, time_updated, permission);
      INSERT INTO session_v2 VALUES ('s','p','slug','/repo','one','1',1,2,'grant');
      CREATE TABLE session_message(id,session_id,type,seq,time_created,time_updated,data);
      INSERT INTO session_message VALUES ('m','s','user',1,1,1,'{}');
      CREATE TABLE blob(hash,mime,bytes,data,time_created);
      INSERT INTO blob VALUES ('file','text/plain',1,x'41',1), ('orphan','text/plain',1,x'42',2);
      CREATE TABLE blob_ref(session_id,message_id,hash,seq);
      INSERT INTO blob_ref VALUES ('s','m','file',1);
      CREATE TABLE credential(value);
      INSERT INTO credential VALUES ('do-not-copy');
      CREATE TABLE automation(id);
      INSERT INTO automation VALUES ('old-job');
    `)
    const attached = await openProfile(target, source)
    expect(attached.some((row) => row.name === "legacy")).toBe(false)
    db.run("UPDATE session_v2 SET title='two'")
    await openProfile(target, source)
    const result = new Database(target, { readonly: true })
    try {
      expect(result.query("SELECT title, permission FROM session_v2").all()).toEqual([
        { title: "one", permission: null },
      ])
      expect(result.query("SELECT commands FROM project").get()).toEqual({ commands: null })
      expect(result.query("SELECT id FROM session_message").get()).toEqual({ id: "m" })
      expect(result.query("SELECT hash FROM blob").all()).toEqual([{ hash: "file" }])
      expect(result.query("SELECT * FROM credential").all()).toEqual([])
      expect(result.query("SELECT * FROM automation").all()).toEqual([])
      expect(db.query("SELECT value FROM credential").get()).toEqual({ value: "do-not-copy" })
    } finally {
      result.close()
    }
  } finally {
    db.close()
  }
})

test("a failed import rolls back bootstrap and retries on next launch", async () => {
  await using tmp = await tmpdir()
  const source = path.join(tmp.path, "source.db")
  const target = path.join(tmp.path, "target.db")
  const db = new Database(source, { create: true })
  try {
    db.exec("CREATE TABLE project(id); CREATE TABLE session_v2(id); INSERT INTO project VALUES ('p')")
    await expect(openProfile(target, source)).rejects.toThrow()
    db.run("DELETE FROM project")
    await openProfile(target, source)
  } finally {
    db.close()
  }
})

test("an unrelated V1-only OpenCode installation does not prevent first launch", async () => {
  await using tmp = await tmpdir()
  const source = path.join(tmp.path, "v1.db")
  const target = path.join(tmp.path, "target.db")
  const db = new Database(source, { create: true })
  try {
    db.exec("CREATE TABLE session(id); INSERT INTO session VALUES ('old')")
    await openProfile(target, source)
    expect(db.query("SELECT * FROM session").all()).toEqual([{ id: "old" }])
    const result = new Database(target, { readonly: true })
    try {
      expect(result.query("SELECT * FROM session_v2").all()).toEqual([])
    } finally {
      result.close()
    }
  } finally {
    db.close()
  }
})
