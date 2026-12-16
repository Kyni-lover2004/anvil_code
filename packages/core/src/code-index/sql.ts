import { blob, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { ProjectSchema } from "../project/schema.js"
import { ProjectTable } from "../project/sql.js"
import { Timestamps } from "../database/schema.sql.js"

export const CodeIndexFileTable = sqliteTable(
  "code_index_file",
  {
    project_id: text()
      .$type<ProjectSchema.ID>()
      .notNull()
      .references(() => ProjectTable.id, { onDelete: "cascade" }),
    path: text().notNull(),
    hash: text().notNull(),
    model: text().notNull(),
    chunk_count: integer().notNull(),
    ...Timestamps,
  },
  (table) => [primaryKey({ columns: [table.project_id, table.path] })],
)

export const CodeIndexChunkTable = sqliteTable(
  "code_index_chunk",
  {
    project_id: text()
      .$type<ProjectSchema.ID>()
      .notNull()
      .references(() => ProjectTable.id, { onDelete: "cascade" }),
    path: text().notNull(),
    chunk_index: integer().notNull(),
    start_line: integer().notNull(),
    end_line: integer().notNull(),
    hash: text().notNull(),
    text: text().notNull(),
    embedding: blob({ mode: "buffer" }).notNull(),
    dimensions: integer().notNull(),
    model: text().notNull(),
    ...Timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.path, table.chunk_index] }),
  ],
)
