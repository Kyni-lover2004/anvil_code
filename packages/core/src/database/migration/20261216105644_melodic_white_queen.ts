import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261216105644_melodic_white_queen",
  statements: [
    `
        CREATE TABLE \`code_index_chunk\` (
          \`project_id\` text NOT NULL,
          \`path\` text NOT NULL,
          \`chunk_index\` integer NOT NULL,
          \`start_line\` integer NOT NULL,
          \`end_line\` integer NOT NULL,
          \`hash\` text NOT NULL,
          \`text\` text NOT NULL,
          \`embedding\` blob NOT NULL,
          \`dimensions\` integer NOT NULL,
          \`model\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`code_index_chunk_pk\` PRIMARY KEY(\`project_id\`, \`path\`, \`chunk_index\`),
          CONSTRAINT \`fk_code_index_chunk_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `
        CREATE TABLE \`code_index_file\` (
          \`project_id\` text NOT NULL,
          \`path\` text NOT NULL,
          \`hash\` text NOT NULL,
          \`model\` text NOT NULL,
          \`chunk_count\` integer NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`code_index_file_pk\` PRIMARY KEY(\`project_id\`, \`path\`),
          CONSTRAINT \`fk_code_index_file_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `,
  ],
}

export default migration
