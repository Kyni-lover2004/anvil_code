export * as ConnectorTool from "./connector.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Credential } from "@opencode/schema/credential"
import { Effect, Schema } from "effect"
import { Form } from "../../form.js"
import { Integration } from "../../integration.js"
import { Permission } from "../../permission.js"

const MethodType = Schema.Literals(["key", "oauth", "command", "external"])
const IntegrationIDInput = Schema.String.annotate({
  description: "Integration ID from connector_list, such as github, gitlab, jira, postgres or http.",
})
const AnswerInput = Schema.optionalKey(Form.Answer).annotate({
  description: "Answers for the connection method's form fields, keyed by field key.",
})
const LabelInput = Schema.optionalKey(Schema.String).annotate({
  description: "Label shown for the saved credential. Defaults to the integration's default label.",
})
const MethodIDInput = Schema.optionalKey(Schema.String).annotate({
  description: "Method ID when the integration offers more than one oauth, command or external method.",
})

const ListOutput = Schema.Struct({
  connectors: Schema.Array(Integration.Info),
}).annotate({ identifier: "Connector.ListOutput" })

const StatusInput = Schema.Struct({
  integrationID: IntegrationIDInput,
  kind: Schema.optionalKey(Schema.Literals(["oauth", "command"])).annotate({
    description: "Poll an oauth or command attempt together with attemptID.",
  }),
  attemptID: Schema.optionalKey(Schema.String).annotate({
    description: "Attempt ID returned by connector_connect, paired with kind.",
  }),
})

const OAuthPoll = Schema.Struct({ kind: Schema.Literal("oauth"), status: Integration.AttemptStatus })
const CommandPoll = Schema.Struct({ kind: Schema.Literal("command"), status: Integration.CommandAttemptStatus })
const Poll = Schema.Union([OAuthPoll, CommandPoll]).annotate({ identifier: "Connector.Poll" })

const StatusOutput = Schema.Struct({
  integration: Integration.Info,
  poll: Schema.optionalKey(Poll),
}).annotate({ identifier: "Connector.StatusOutput" })

const ConnectInput = Schema.Struct({
  integrationID: IntegrationIDInput,
  method: Schema.optionalKey(MethodType).annotate({
    description:
      "Connection method to use: key, oauth, command or external. Omit to use key when offered, otherwise the first available interactive method.",
  }),
  methodID: MethodIDInput,
  key: Schema.optionalKey(Schema.String).annotate({
    description: "Secret value for the key method. Never echoed back in the result.",
  }),
  answer: AnswerInput,
  label: LabelInput,
})

const ConnectOutput = Schema.Struct({
  integration: Integration.Info,
  method: MethodType,
  oauth: Schema.optionalKey(Integration.Attempt),
  command: Schema.optionalKey(Integration.CommandAttempt),
}).annotate({ identifier: "Connector.ConnectOutput" })

const CompleteInput = Schema.Struct({
  integrationID: IntegrationIDInput,
  attemptID: Schema.String.annotate({ description: "OAuth attempt ID returned by connector_connect." }),
  code: Schema.optionalKey(Schema.String).annotate({
    description: "Authorization code or redirect URL when the oauth method asks for one.",
  }),
})

const CompleteOutput = Schema.Struct({
  integration: Integration.Info,
  attemptID: Schema.String,
  completed: Schema.Literal(true),
}).annotate({ identifier: "Connector.CompleteOutput" })

const CancelInput = Schema.Struct({
  integrationID: IntegrationIDInput,
  attemptID: Schema.String.annotate({ description: "Attempt ID returned by connector_connect." }),
  kind: Schema.Literals(["oauth", "command"]).annotate({ description: "Kind of attempt to cancel." }),
})

const CancelOutput = Schema.Struct({
  integrationID: Schema.String,
  attemptID: Schema.String,
  kind: Schema.Literals(["oauth", "command"]),
  cancelled: Schema.Literal(true),
}).annotate({ identifier: "Connector.CancelOutput" })

const ActivateInput = Schema.Struct({
  integrationID: IntegrationIDInput,
  credentialID: Schema.String.annotate({ description: "Credential ID from connector_list or connector_status." }),
})

const ActivateOutput = Schema.Struct({
  integration: Integration.Info,
  credentialID: Schema.String,
}).annotate({ identifier: "Connector.ActivateOutput" })

const DisconnectInput = Schema.Struct({
  integrationID: IntegrationIDInput,
  credentialID: Schema.optionalKey(Schema.String).annotate({
    description: "Credential ID to remove. Omit to disconnect the active credential of the connector.",
  }),
})

const DisconnectOutput = Schema.Struct({
  integration: Integration.Info,
  integrationID: Schema.String,
  credentialID: Schema.String,
}).annotate({ identifier: "Connector.DisconnectOutput" })

const messageOf = (error: unknown): string => {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { readonly message?: unknown }).message
    if (typeof message === "string" && message) return message
  }
  return String(error)
}

const failure = (prefix: string, error: unknown) => new ToolFailure({ message: `${prefix}: ${messageOf(error)}`, error })
const refusal = (message: string) => new ToolFailure({ message })

const toToolFailure = (error: unknown) =>
  error instanceof ToolFailure ? error : new ToolFailure({ message: messageOf(error), error })

const getIntegration = (ctx: Context, id: Integration.ID) =>
  ctx.integration.get({ integrationID: id }).pipe(
    Effect.map((result) => result.data),
    Effect.mapError((error) => {
      const message = messageOf(error)
      if (message.includes(`Integration not found: ${id}`)) return refusal(`Unknown connector: ${id}`)
      return failure(`Unable to load connector ${id}`, error)
    }),
  )

const refreshIntegration = (ctx: Context, id: Integration.ID, fallback: Integration.Info) =>
  ctx.integration.get({ integrationID: id }).pipe(
    Effect.map((result) => result.data),
    Effect.orElseSucceed(() => fallback),
  )

const validateForm = (form: ReadonlyArray<Form.Field> | undefined, answer: Form.Answer, method: string) => {
  if (!form) {
    if (Object.keys(answer).length > 0) return `${method} method does not accept a form answer`
    return
  }
  return Form.validateFields(form) ?? Form.validateAnswer(form, answer)
}

const formatConnection = (connection: Integration.Info["connections"][number]) => {
  if (connection.type === "env") {
    return `${connection.name} (environment)${connection.status ? ` — ${connection.status.message}` : ""}`
  }
  return `${connection.label} [${connection.id}] (${connection.method})${connection.status ? ` — ${connection.status.message}` : ""}`
}

const describeMethods = (integration: Integration.Info) => {
  if (integration.methods.length === 0) return "none"
  return integration.methods
    .map((method) => {
      if (method.type === "key") return `key${method.label ? ` (${method.label})` : ""}`
      if (method.type === "env") return `env (${method.names.join(", ")})`
      return `${method.type} ${method.id} (${method.label})`
    })
    .join(", ")
}

const describeIntegration = (integration: Integration.Info) => {
  const description =
    typeof integration.metadata?.description === "string" ? ` — ${integration.metadata.description}` : ""
  const connections =
    integration.connections.length === 0
      ? "not connected"
      : `${integration.connections.length} connection(s): ${integration.connections.map(formatConnection).join("; ")}`
  return `${integration.id} (${integration.name})${description}\n  Methods: ${describeMethods(integration)}\n  Connections: ${connections}`
}

const describePoll = (poll: { readonly kind: "oauth" | "command"; readonly status: { readonly status: string; readonly time: { readonly created: number; readonly expires: number }; readonly message?: string } }) =>
  `${poll.kind} attempt ${poll.status.status}${poll.status.message ? `: ${poll.status.message}` : ""} (expires ${new Date(poll.status.time.expires).toISOString()})`

const selectOAuth = (integration: Integration.Info, methodID: string | undefined) => {
  const methods = integration.methods.filter((method) => method.type === "oauth")
  const selected = methodID ? methods.find((method) => method.id === methodID) : methods[0]
  if (!selected)
    return refusal(
      methodID
        ? `Connector ${integration.id} has no oauth method "${methodID}". Available methods: ${describeMethods(integration)}`
        : `Connector ${integration.id} has no oauth connection method.`,
    )
  return selected
}

const selectCommand = (integration: Integration.Info, methodID: string | undefined) => {
  const methods = integration.methods.filter((method) => method.type === "command")
  const selected = methodID ? methods.find((method) => method.id === methodID) : methods[0]
  if (!selected)
    return refusal(
      methodID
        ? `Connector ${integration.id} has no command method "${methodID}". Available methods: ${describeMethods(integration)}`
        : `Connector ${integration.id} has no command connection method.`,
    )
  return selected
}

const selectExternal = (integration: Integration.Info, methodID: string | undefined) => {
  const methods = integration.methods.filter((method) => method.type === "external")
  const selected = methodID ? methods.find((method) => method.id === methodID) : methods[0]
  if (!selected)
    return refusal(
      methodID
        ? `Connector ${integration.id} has no external method "${methodID}". Available methods: ${describeMethods(integration)}`
        : `Connector ${integration.id} has no external connection method.`,
    )
  return selected
}

const defaultMethod = (integration: Integration.Info): "key" | "oauth" | "command" | "external" | undefined => {
  if (integration.methods.some((method) => method.type === "key")) return "key"
  if (integration.methods.some((method) => method.type === "oauth")) return "oauth"
  if (integration.methods.some((method) => method.type === "command")) return "command"
  if (integration.methods.some((method) => method.type === "external")) return "external"
  return undefined
}

export const Plugin = {
  id: "opencode.tool.connector",
  effect: Effect.fn("ConnectorTool.Plugin")(function* (ctx: Context) {
    const permission = yield* Permission.Service

    yield* ctx.tool.transform((editor) => {
      editor.namespace({
        name: "connector",
        description:
          "Inspect and manage service connectors (integrations): list available connectors, check status and connection attempts, connect with an API key, OAuth, local CLI command or external sign-in, activate or disconnect credentials. Secret values are never returned.",
      })
      editor.add({
        name: "list",
        description:
          "List built-in service connectors with their connection methods and current connection labels, environment variable names and statuses. Never returns secret values.",
        input: Schema.Struct({}),
        output: ListOutput,
        options: { namespace: "connector", codemode: { idempotent: true } },
        execute: () =>
          ctx.integration.list().pipe(
            Effect.map((result) => {
              const connectors = result.data.filter((integration) => integration.metadata?.category === "integration")
              return {
                output: { connectors },
                content:
                  connectors.length === 0
                    ? "No connectors are registered."
                    : connectors.map(describeIntegration).join("\n"),
              }
            }),
            Effect.mapError((error) => failure("Unable to list connectors", error)),
          ),
      })
      editor.add({
        name: "status",
        description:
          "Show one connector's methods and connections, or poll an OAuth or command connection attempt returned by connector_connect. Never returns secret values.",
        input: StatusInput,
        output: StatusOutput,
        options: { namespace: "connector", codemode: { idempotent: true } },
        execute: (input) =>
          Effect.gen(function* () {
            const integrationID = Integration.ID.make(input.integrationID)
            const integration = yield* getIntegration(ctx, integrationID)
            if (input.kind === undefined && input.attemptID === undefined) {
              return { output: { integration }, content: describeIntegration(integration) }
            }
            if (input.kind === undefined || input.attemptID === undefined) {
              return yield* refusal("Pass both kind and attemptID to poll a connection attempt.")
            }
            const attemptID = Integration.AttemptID.make(input.attemptID)
            if (input.kind === "oauth") {
              const status = yield* ctx.integration.oauth
                .status({ integrationID, attemptID })
                .pipe(Effect.mapError((error) => failure(`Unable to check oauth attempt for ${integration.id}`, error)))
              const poll = { kind: "oauth" as const, status: status.data }
              return {
                output: { integration, poll },
                content: `${integration.id}: ${describePoll(poll)}`,
              }
            }
            const status = yield* ctx.integration.command
              .status({ integrationID, attemptID })
              .pipe(Effect.mapError((error) => failure(`Unable to check command attempt for ${integration.id}`, error)))
            const poll = { kind: "command" as const, status: status.data }
            return {
              output: { integration, poll },
              content: `${integration.id}: ${describePoll(poll)}`,
            }
          }).pipe(Effect.mapError(toToolFailure)),
      })
      editor.add({
        name: "connect",
        description:
          "Start or complete a connector sign-in using its key, oauth, command or external method. Key accepts the secret in key plus form answers in answer; oauth returns a URL/instructions and attemptID; command starts a local authentication command and returns an attemptID. Secret values are never returned.",
        input: ConnectInput,
        output: ConnectOutput,
        options: { namespace: "connector", permission: "integration.connect", codemode: { idempotent: false } },
        execute: (input, context) =>
          Effect.gen(function* () {
            const integrationID = Integration.ID.make(input.integrationID)
            yield* permission.assert({
              action: "integration.connect",
              resources: [String(integrationID)],
              save: [String(integrationID)],
              ...Permission.invocation(context),
            })
            const integration = yield* getIntegration(ctx, integrationID)
            const methodType = input.method ?? defaultMethod(integration)
            if (methodType === undefined) {
              return yield* refusal(
                `Connector ${integration.id} has no connection methods. Available methods: ${describeMethods(integration)}`,
              )
            }
            const answer = input.answer ?? {}

            if (methodType === "key") {
              if (input.methodID !== undefined) {
                return yield* refusal("methodID is not used with the key method.")
              }
              const keyMethod = integration.methods.find((method) => method.type === "key")
              if (!keyMethod)
                return yield* refusal(
                  `Connector ${integration.id} has no key connection method. Available methods: ${describeMethods(integration)}`,
                )
              if (input.key === undefined || input.key.trim().length === 0) {
                return yield* refusal(`A non-empty key is required to connect ${integration.id} with its key method.`)
              }
              const invalid = validateForm(keyMethod.form, answer, "Key")
              if (invalid) return yield* refusal(`Invalid form answer for ${integration.id}: ${invalid}`)
              yield* ctx.integration.connect
                .key({
                  integrationID,
                  key: input.key,
                  answer: input.answer,
                  label: input.label,
                })
                .pipe(Effect.mapError((error) => failure(`Unable to connect ${integration.id}`, error)))
              const refreshed = yield* refreshIntegration(ctx, integrationID, integration)
              return {
                output: { integration: refreshed, method: "key" as const },
                content: `Connected ${integration.id} with a key credential.`,
              }
            }

            if (methodType === "external") {
              if (input.key !== undefined && input.key.trim().length > 0) {
                return yield* refusal("key is not used with the external method.")
              }
              const method = selectExternal(integration, input.methodID)
              if (method instanceof ToolFailure) return yield* method
              const invalid = validateForm(method.form, answer, "External")
              if (invalid) return yield* refusal(`Invalid form answer for ${integration.id}: ${invalid}`)
              yield* ctx.integration.connect
                .external({
                  integrationID,
                  methodID: Integration.MethodID.make(method.id),
                  answer: input.answer,
                  label: input.label,
                })
                .pipe(Effect.mapError((error) => failure(`Unable to connect ${integration.id}`, error)))
              const refreshed = yield* refreshIntegration(ctx, integrationID, integration)
              return {
                output: { integration: refreshed, method: "external" as const },
                content: `Connected ${integration.id} with external method ${method.id}.`,
              }
            }

            if (methodType === "command") {
              if (input.key !== undefined && input.key.trim().length > 0) {
                return yield* refusal("key is not used with the command method.")
              }
              if (Object.keys(answer).length > 0) {
                return yield* refusal("Command method does not accept a form answer.")
              }
              const method = selectCommand(integration, input.methodID)
              if (method instanceof ToolFailure) return yield* method
              const result = yield* ctx.integration.command
                .connect({
                  integrationID,
                  methodID: Integration.MethodID.make(method.id),
                  label: input.label,
                })
                .pipe(Effect.mapError((error) => failure(`Unable to start command sign-in for ${integration.id}`, error)))
              const attempt = result.data
              return {
                output: { integration, method: "command" as const, command: attempt },
                content: [
                  `Started command sign-in for ${integration.id} with method ${method.id}.`,
                  `Attempt: ${attempt.attemptID}`,
                  `Expires: ${new Date(attempt.time.expires).toISOString()}`,
                  `Poll with connector_status using kind "command" and attemptID "${attempt.attemptID}".`,
                ].join("\n"),
              }
            }

            if (input.key !== undefined && input.key.trim().length > 0) {
              return yield* refusal("key is not used with the oauth method.")
            }
            const method = selectOAuth(integration, input.methodID)
            if (method instanceof ToolFailure) return yield* method
            if (method.form) {
              const invalid = validateForm(method.form, answer, "OAuth")
              if (invalid) return yield* refusal(`Invalid form answer for ${integration.id}: ${invalid}`)
            }
            const result = yield* ctx.integration.oauth
              .connect({
                integrationID,
                methodID: Integration.MethodID.make(method.id),
                answer: input.answer,
                label: input.label,
              })
              .pipe(Effect.mapError((error) => failure(`Unable to start oauth sign-in for ${integration.id}`, error)))
            const attempt = result.data
            return {
              output: { integration, method: "oauth" as const, oauth: attempt },
              content: [
                `Started oauth sign-in for ${integration.id} with method ${method.id}.`,
                `Attempt: ${attempt.attemptID}`,
                `Instructions: ${attempt.instructions}`,
                `URL: ${attempt.url}`,
                ...(attempt.notice ? [`Notice: ${attempt.notice}`] : []),
                `Mode: ${attempt.mode}${attempt.paste ? " (accepts a pasted redirect URL)" : ""}`,
                `Expires: ${new Date(attempt.time.expires).toISOString()}`,
                attempt.mode === "code"
                  ? `Finish with connector_complete and code, or connector_cancel using attemptID "${attempt.attemptID}".`
                  : `Poll with connector_status using kind "oauth" and attemptID "${attempt.attemptID}", or cancel with connector_cancel.`,
              ].join("\n"),
            }
          }).pipe(Effect.mapError(toToolFailure)),
      })
      editor.add({
        name: "complete",
        description:
          "Finish an OAuth connector sign-in that uses code or pasted redirect mode by submitting the code or redirect URL to the attempt from connector_connect.",
        input: CompleteInput,
        output: CompleteOutput,
        options: { namespace: "connector", permission: "integration.connect", codemode: { idempotent: false } },
        execute: (input, context) =>
          Effect.gen(function* () {
            const integrationID = Integration.ID.make(input.integrationID)
            yield* permission.assert({
              action: "integration.connect",
              resources: [String(integrationID)],
              save: [String(integrationID)],
              ...Permission.invocation(context),
            })
            const integration = yield* getIntegration(ctx, integrationID)
            const attemptID = Integration.AttemptID.make(input.attemptID)
            yield* ctx.integration.oauth
              .complete({
                integrationID,
                attemptID,
                code: input.code,
              })
              .pipe(Effect.mapError((error) => failure(`Unable to complete oauth sign-in for ${integration.id}`, error)))
            const refreshed = yield* refreshIntegration(ctx, integrationID, integration)
            return {
              output: { integration: refreshed, attemptID: input.attemptID, completed: true as const },
              content: `Completed oauth sign-in for ${integration.id} (attempt ${input.attemptID}).`,
            }
          }).pipe(Effect.mapError(toToolFailure)),
      })
      editor.add({
        name: "cancel",
        description: "Cancel a pending OAuth or command connector sign-in attempt.",
        input: CancelInput,
        output: CancelOutput,
        options: { namespace: "connector", permission: "integration.connect", codemode: { idempotent: false } },
        execute: (input, context) =>
          Effect.gen(function* () {
            const integrationID = Integration.ID.make(input.integrationID)
            yield* permission.assert({
              action: "integration.connect",
              resources: [String(integrationID)],
              save: [String(integrationID)],
              ...Permission.invocation(context),
            })
            yield* getIntegration(ctx, integrationID)
            const attemptID = Integration.AttemptID.make(input.attemptID)
            if (input.kind === "oauth") {
              yield* ctx.integration.oauth
                .cancel({ integrationID, attemptID })
                .pipe(Effect.mapError((error) => failure(`Unable to cancel oauth attempt for ${integrationID}`, error)))
            } else {
              yield* ctx.integration.command
                .cancel({ integrationID, attemptID })
                .pipe(Effect.mapError((error) => failure(`Unable to cancel command attempt for ${integrationID}`, error)))
            }
            return {
              output: {
                integrationID: input.integrationID,
                attemptID: input.attemptID,
                kind: input.kind,
                cancelled: true as const,
              },
              content: `Cancelled ${input.kind} attempt ${input.attemptID} for ${integrationID}.`,
            }
          }).pipe(Effect.mapError(toToolFailure)),
      })
      editor.add({
        name: "activate",
        description: "Select one of a connector's saved credentials as the active connection.",
        input: ActivateInput,
        output: ActivateOutput,
        options: { namespace: "connector", permission: "integration.connect", codemode: { idempotent: false } },
        execute: (input, context) =>
          Effect.gen(function* () {
            const integrationID = Integration.ID.make(input.integrationID)
            yield* permission.assert({
              action: "integration.connect",
              resources: [String(integrationID)],
              save: [String(integrationID)],
              ...Permission.invocation(context),
            })
            const integration = yield* getIntegration(ctx, integrationID)
            const connection = integration.connections.find(
              (item) => item.type === "credential" && item.id === input.credentialID,
            )
            if (!connection) {
              return yield* refusal(`Credential ${input.credentialID} does not belong to connector ${integration.id}.`)
            }
            yield* ctx.integration.connection
              .activate(Credential.ID.make(input.credentialID))
              .pipe(Effect.mapError((error) => failure(`Unable to activate credential for ${integration.id}`, error)))
            const refreshed = yield* refreshIntegration(ctx, integrationID, integration)
            return {
              output: { integration: refreshed, credentialID: input.credentialID },
              content: `Activated credential ${input.credentialID} for ${integration.id}.`,
            }
          }).pipe(Effect.mapError(toToolFailure)),
      })
      editor.add({
        name: "disconnect",
        description:
          "Disconnect a connector by removing its active credential or a named credential that belongs to it. Environment-provided connections cannot be removed here and are reported with the variable to unset.",
        input: DisconnectInput,
        output: DisconnectOutput,
        options: { namespace: "connector", permission: "integration.connect", codemode: { idempotent: false } },
        execute: (input, context) =>
          Effect.gen(function* () {
            const integrationID = Integration.ID.make(input.integrationID)
            yield* permission.assert({
              action: "integration.connect",
              resources: [String(integrationID)],
              save: [String(integrationID)],
              ...Permission.invocation(context),
            })
            const integration = yield* getIntegration(ctx, integrationID)
            let credentialID = input.credentialID
            if (credentialID !== undefined) {
              const connection = integration.connections.find(
                (item) => item.type === "credential" && item.id === credentialID,
              )
              if (!connection) {
                return yield* refusal(`Credential ${credentialID} does not belong to connector ${integration.id}.`)
              }
            } else {
              const active = yield* ctx.integration.connection
                .active(integrationID)
                .pipe(Effect.mapError((error) => failure(`Unable to read the active connection for ${integration.id}`, error)))
              if (!active) return yield* refusal(`Connector ${integration.id} is not connected.`)
              if (active.type === "env") {
                return yield* refusal(
                  `Connector ${integration.id} is connected through environment variable ${active.name}. Unset ${active.name} to disconnect.`,
                )
              }
              credentialID = active.id
            }
            const removedID = credentialID
            yield* ctx.integration.connection
              .remove(Credential.ID.make(removedID))
              .pipe(Effect.mapError((error) => failure(`Unable to disconnect ${integration.id}`, error)))
            const refreshed = yield* refreshIntegration(ctx, integrationID, integration)
            return {
              output: { integration: refreshed, integrationID: input.integrationID, credentialID: removedID },
              content: `Disconnected ${integration.id} by removing credential ${removedID}.`,
            }
          }).pipe(Effect.mapError(toToolFailure)),
      })
    })
  }),
}
