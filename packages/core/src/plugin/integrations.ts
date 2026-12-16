export * as IntegrationsPlugin from "./integrations.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Form } from "@opencode/schema/form"
import { Effect } from "effect"

interface Definition {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly keys: {
    readonly keyLabel: string
    readonly form?: Form.Fields
    readonly env: ReadonlyArray<string>
  }
  readonly command?: {
    readonly id: string
    readonly label: string
    readonly command: ReadonlyArray<string>
  }
}

const DEFINITIONS: ReadonlyArray<Definition> = [
  {
    id: "github",
    name: "GitHub",
    description: "Issues, pull requests, repositories and actions through the GitHub API or the gh CLI.",
    keys: {
      keyLabel: "Personal access token",
      env: ["GH_TOKEN", "GITHUB_TOKEN"],
    },
    command: {
      id: "gh-cli",
      label: "Use GitHub CLI token",
      command: ["gh", "auth", "token"],
    },
  },
  {
    id: "linear",
    name: "Linear",
    description: "Issues, projects and cycles through the Linear GraphQL API.",
    keys: {
      keyLabel: "Personal API key",
      env: ["LINEAR_API_KEY"],
    },
  },
  {
    id: "jira",
    name: "Jira",
    description: "Jira Cloud issues, boards and projects through the API with an email and API token.",
    keys: {
      keyLabel: "API token",
      form: [
        {
          type: "string",
          key: "siteUrl",
          title: "Site URL",
          description: "Base URL of your Jira Cloud site, for example https://your-team.atlassian.net",
          format: "uri",
          placeholder: "https://your-team.atlassian.net",
          required: true,
        },
        {
          type: "string",
          key: "email",
          title: "Account email",
          format: "email",
          placeholder: "you@example.com",
          required: true,
        },
      ],
      env: ["JIRA_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"],
    },
  },
  {
    id: "slack",
    name: "Slack",
    description: "Channels, messages and threads through a Slack bot or user token.",
    keys: {
      keyLabel: "Bot or user token",
      env: ["SLACK_BOT_TOKEN"],
    },
  },
  {
    id: "telegram",
    name: "Telegram",
    description: "Chats and messages through the Telegram Bot API.",
    keys: {
      keyLabel: "Bot token",
      env: ["TELEGRAM_BOT_TOKEN"],
    },
  },
  {
    id: "gitlab",
    name: "GitLab",
    description: "Projects, merge requests, pipelines and issues on gitlab.com or a self-managed GitLab instance.",
    keys: {
      keyLabel: "Personal access token",
      form: [
        {
          type: "string",
          key: "instanceUrl",
          title: "Instance URL",
          description: "Base URL of your GitLab instance. Leave blank to use https://gitlab.com.",
          format: "uri",
          placeholder: "https://gitlab.com",
          default: "https://gitlab.com",
          required: false,
        },
      ],
      env: ["GITLAB_TOKEN"],
    },
  },
  {
    id: "notion",
    name: "Notion",
    description: "Pages, databases and search through the Notion API.",
    keys: {
      keyLabel: "Internal integration token",
      env: ["NOTION_API_KEY", "NOTION_TOKEN"],
    },
  },
  {
    id: "postgres",
    name: "PostgreSQL",
    description: "Queries and schema inspection against a PostgreSQL database.",
    keys: {
      keyLabel: "Password",
      form: [
        {
          type: "string",
          key: "host",
          title: "Host",
          placeholder: "localhost",
          required: true,
        },
        {
          type: "integer",
          key: "port",
          title: "Port",
          default: 5432,
          minimum: 1,
          maximum: 65535,
          required: false,
        },
        {
          type: "string",
          key: "database",
          title: "Database",
          placeholder: "postgres",
          required: true,
        },
        {
          type: "string",
          key: "user",
          title: "User",
          placeholder: "postgres",
          required: true,
        },
        {
          type: "string",
          key: "sslmode",
          title: "SSL mode",
          description: "PostgreSQL sslmode value, such as require, prefer or disable.",
          default: "prefer",
          required: false,
        },
      ],
      env: ["DATABASE_URL", "POSTGRES_URL"],
    },
  },
  {
    id: "http",
    name: "HTTP API",
    description: "Authenticated HTTP requests against a REST or JSON API with a base URL.",
    keys: {
      keyLabel: "API token",
      form: [
        {
          type: "string",
          key: "baseUrl",
          title: "Base URL",
          description: "Base URL that requests are resolved against, for example https://api.example.com",
          format: "uri",
          placeholder: "https://api.example.com",
          required: true,
        },
        {
          type: "string",
          key: "header",
          title: "Header name",
          description: "Request header that carries the credential.",
          default: "Authorization",
          required: false,
        },
        {
          type: "string",
          key: "scheme",
          title: "Header scheme",
          description: "Prefix placed before the token, such as Bearer. Leave blank to send the raw token.",
          default: "Bearer",
          required: false,
        },
      ],
      env: ["HTTP_API_TOKEN", "HTTP_TOKEN"],
    },
  },
]

export const Plugin = define({
  id: "opencode.integrations",
  effect: Effect.fn("IntegrationsPlugin")(function* (ctx) {
    yield* ctx.integration.transform((editor) => {
      for (const definition of DEFINITIONS) {
        editor.update(definition.id, (integration) => {
          integration.name = definition.name
          integration.metadata = {
            source: "builtin",
            category: "integration",
            description: definition.description,
          }
        })
        editor.method.update({
          integrationID: definition.id,
          method: { type: "key", label: definition.keys.keyLabel, form: definition.keys.form },
        })
        editor.method.update({
          integrationID: definition.id,
          method: { type: "env", names: [...definition.keys.env] },
        })
        if (definition.command) {
          editor.method.update({
            integrationID: definition.id,
            method: {
              id: definition.command.id,
              type: "command",
              label: definition.command.label,
              command: [...definition.command.command],
            },
          })
        }
      }
    })
  }),
})
