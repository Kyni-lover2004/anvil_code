import { describe, expect } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Integration } from "@opencode/core/integration"
import { IntegrationsPlugin } from "@opencode/core/plugin/integrations"
import { testEffect } from "../lib/effect"
import { host, integrationHost } from "./host"

const layer = AppNodeBuilder.build(LayerNode.group([Integration.node, Bus.node]))
const it = testEffect(layer)

describe("IntegrationsPlugin", () => {
  it.effect("registers built-in connector definitions and their connection methods", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const scope = yield* Scope.fork(yield* Scope.Scope)
      yield* IntegrationsPlugin.Plugin.effect(host({ integration: integrationHost(integrations) })).pipe(
        Scope.provide(scope),
      )

      const list = yield* integrations.list()
      expect(list.map((entry) => String(entry.id)).sort()).toEqual([
        "github",
        "gitlab",
        "http",
        "jira",
        "linear",
        "notion",
        "postgres",
        "slack",
        "telegram",
      ])
      for (const entry of list) {
        expect(entry.metadata).toMatchObject({ source: "builtin", category: "integration" })
        expect(entry.methods.some((method) => method.type === "key")).toBe(true)
        expect(entry.methods.some((method) => method.type === "env")).toBe(true)
      }

      const github = yield* integrations.get(Integration.ID.make("github"))
      expect(github?.methods.some((method) => method.type === "command" && method.command[0] === "gh")).toBe(true)

      const jira = yield* integrations.get(Integration.ID.make("jira"))
      const key = jira?.methods.find((method) => method.type === "key")
      expect(key?.form?.map((field) => field.key)).toEqual(["siteUrl", "email"])

      const env = jira?.methods.find((method) => method.type === "env")
      expect(env).toMatchObject({ type: "env", names: ["JIRA_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"] })

      const gitlab = yield* integrations.get(Integration.ID.make("gitlab"))
      expect(gitlab?.methods.find((method) => method.type === "key")?.form?.map((field) => field.key)).toEqual([
        "instanceUrl",
      ])
      expect(gitlab?.methods.find((method) => method.type === "env")).toMatchObject({
        type: "env",
        names: ["GITLAB_TOKEN"],
      })

      const postgres = yield* integrations.get(Integration.ID.make("postgres"))
      expect(postgres?.methods.find((method) => method.type === "key")?.form?.map((field) => field.key)).toEqual([
        "host",
        "port",
        "database",
        "user",
        "sslmode",
      ])

      const http = yield* integrations.get(Integration.ID.make("http"))
      expect(http?.methods.find((method) => method.type === "key")?.form?.map((field) => field.key)).toEqual([
        "baseUrl",
        "header",
        "scheme",
      ])

      yield* Scope.close(scope, Exit.void)
      expect(yield* integrations.list()).toEqual([])
    }),
  )
})
