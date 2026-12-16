import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261216113141_fine_odin",
  statements: [
    `ALTER TABLE \`automation\` ADD \`budget\` text;`,
    `ALTER TABLE \`automation\` ADD \`policy\` text;`,
    `ALTER TABLE \`automation\` ADD \`budget_usage\` text;`,
  ],
}

export default migration
