import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { DateTime, Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelRouting } from "@opencode/core/model-routing"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Document, Info as ConfigInfo } from "@opencode/schema/config"
import { ConfigRouting } from "@opencode/schema/config/routing"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

const decodeRouting = Schema.decodeUnknownSync(ConfigRouting.Info)
const zero = Money.USDPerMillionTokens.zero

function model(
  id: string,
  options: {
    provider?: string
    input?: number
    output?: number
    context?: number
    outputLimit?: number
    released?: number
    tools?: boolean
    enabled?: boolean
    status?: Model.Info["status"]
    variants?: readonly string[]
  } = {},
): Model.Info {
  return {
    id: Model.ID.make(id),
    modelID: Model.ID.make(id),
    providerID: Provider.ID.make(options.provider ?? "test"),
    name: id,
    capabilities: {
      tools: options.tools ?? true,
      input: ["text"],
      output: ["text"],
    },
    variants: (options.variants ?? []).map((variant) => ({
      id: Model.VariantID.make(variant),
      name: variant,
    })),
    time: { released: options.released ?? 0 },
    cost:
      options.input === undefined && options.output === undefined
        ? []
        : [
            {
              input: Money.USDPerMillionTokens.make(options.input ?? 0),
              output: Money.USDPerMillionTokens.make(options.output ?? 0),
              cache: { read: zero, write: zero },
            },
          ],
    status: options.status ?? "active",
    enabled: options.enabled ?? true,
    limit: { context: options.context ?? 128_000, output: options.outputLimit ?? 32_000 },
  }
}

const cheap = model("cheap", {
  input: 0.5,
  output: 1,
  context: 16_000,
  outputLimit: 4_000,
  released: 100,
})
const standard = model("standard", {
  input: 1,
  output: 2,
  context: 256_000,
  outputLimit: 32_000,
  released: 200,
})
const premium = model("premium", {
  input: 20,
  output: 80,
  context: 256_000,
  outputLimit: 64_000,
  released: 300,
})
const available = [cheap, standard, premium]

const build = Agent.ID.make("build")
const plan = Agent.ID.make("plan")

describe("ModelRouting.roleFor", () => {
  test("maps primary agents to planner or worker and keeps auxiliary requests unrouted", () => {
    expect(ModelRouting.roleFor({ kind: "primary", agent: plan })).toBe("planner")
    expect(ModelRouting.roleFor({ kind: "primary", agent: build })).toBe("worker")
    expect(ModelRouting.roleFor({ kind: "generate", agent: build })).toBe("worker")
    expect(ModelRouting.roleFor({ kind: "generate", agent: build, role: "critic" })).toBe("critic")
    expect(ModelRouting.roleFor({ kind: "title", agent: build })).toBeUndefined()
    expect(ModelRouting.roleFor({ kind: "compaction", agent: build })).toBeUndefined()
  })
})

describe("ModelRouting.selectAuto", () => {
  test("selects deterministically per strategy", () => {
    expect(ModelRouting.selectAuto({ strategy: "economy" }, available)?.id as string).toBe("cheap")
    expect(ModelRouting.selectAuto({ strategy: "balanced" }, available)?.id as string).toBe("standard")
    expect(ModelRouting.selectAuto({ strategy: "quality" }, available)?.id as string).toBe("premium")
    expect(ModelRouting.selectAuto(undefined, available)?.id as string).toBe("standard")
  })

  test("honors capability, price and context filters", () => {
    const toolLess = model("tool-less", {
      input: 0,
      output: 0,
      context: 1_000_000,
      outputLimit: 128_000,
      released: 400,
      tools: false,
    })
    expect(ModelRouting.selectAuto({ strategy: "quality" }, [toolLess, ...available])?.id as string).toBe("tool-less")
    expect(
      ModelRouting.selectAuto({ strategy: "quality", capabilities: ["tools"] }, [toolLess, ...available])?.id as string,
    ).toBe("premium")
    expect(
      ModelRouting.selectAuto({ strategy: "economy", maxCost: 1.5, minContext: 10_000 }, available)?.id as string,
    ).toBe("cheap")
    expect(ModelRouting.selectAuto({ strategy: "economy", maxCost: 0.5 }, available)).toBeUndefined()
    expect(ModelRouting.selectAuto({ strategy: "economy", minContext: 500_000 }, available)).toBeUndefined()
  })

  test("skips disabled and deprecated models", () => {
    const disabled = model("disabled", { input: 0, output: 0, released: 500, enabled: false })
    const deprecated = model("deprecated", { input: 0, output: 0, released: 500, status: "deprecated" })
    expect(ModelRouting.selectAuto({ strategy: "quality" }, [disabled, deprecated, ...available])?.id as string).toBe("premium")
  })

  test("breaks ties by provider and model id", () => {
    const a = model("m", { provider: "alpha", context: 100_000 })
    const b = model("m", { provider: "beta", context: 100_000 })
    expect(ModelRouting.selectAuto({ strategy: "balanced" }, [b, a])?.providerID as string).toBe("alpha")
    const one = model("a", { context: 100_000 })
    const two = model("b", { context: 100_000 })
    expect(ModelRouting.selectAuto({ strategy: "balanced" }, [two, one])?.id as string).toBe("a")
  })
})

describe("ModelRouting.evaluate", () => {
  test("resolves explicit roles with variant validation and falls back when unavailable", () => {
    const routing = decodeRouting({
      planner: "openai/reasoner#high",
      worker: "missing/model",
      critic: "auto",
    })
    const catalog = [
      model("reasoner", { provider: "openai", variants: ["low", "high"] }),
      model("cheap", { provider: "test" }),
      standard,
      premium,
    ]
    const planner = ModelRouting.evaluate({ role: "planner", routing, available: catalog })
    expect(planner?.target).toMatchObject({
      source: "configured",
      attempt: 0,
      variant: "high",
    })
    expect(planner?.target?.info.id as string).toBe("reasoner")

    expect(ModelRouting.evaluate({ role: "worker", routing, available: catalog })).toEqual({
      role: "worker",
      maxAttempts: 0,
      reason: "worker route is unavailable",
    })
    expect(ModelRouting.evaluate({ role: "critic", routing, available: catalog })?.target).toMatchObject({
      source: "auto",
      attempt: 0,
    })
    expect(ModelRouting.evaluate({ role: "critic", routing, available: catalog })?.target?.info.id as string).toBe("reasoner")
    expect(ModelRouting.evaluate({ role: "advisor", routing, available: catalog })).toEqual({
      role: "advisor",
      maxAttempts: 0,
      reason: "no advisor route configured",
    })
    expect(ModelRouting.evaluate({ role: "planner", routing: undefined, available: catalog })).toBeUndefined()

    const missingVariant = decodeRouting({ planner: "openai/reasoner#absent" })
    expect(ModelRouting.evaluate({ role: "planner", routing: missingVariant, available: catalog })?.target).toBeUndefined()
  })

  test("escalates after failures to the role target and bounds attempts", () => {
    const routing = decodeRouting({
      worker: "test/cheap",
      escalation: { worker: "test/premium", afterFailures: 2, maxAttempts: 2 },
    })
    const catalog = [cheap, standard, premium]
    expect(
      ModelRouting.evaluate({ role: "worker", routing, available: catalog, state: { failures: 1, escalatedAttempts: 0 } })
        ?.target?.source,
    ).toBe("configured")

    const first = ModelRouting.evaluate({
      role: "worker",
      routing,
      available: catalog,
      state: { failures: 2, escalatedAttempts: 0 },
    })
    expect(first?.target).toMatchObject({ source: "escalated", attempt: 1 })
    expect(first?.target?.info.id as string).toBe("premium")
    expect(first?.maxAttempts).toBe(2)

    const second = ModelRouting.evaluate({
      role: "worker",
      routing,
      available: catalog,
      state: { failures: 3, escalatedAttempts: 1 },
    })
    expect(second?.target).toMatchObject({ source: "escalated", attempt: 2 })

    const exhausted = ModelRouting.evaluate({
      role: "worker",
      routing,
      available: catalog,
      state: { failures: 4, escalatedAttempts: 2 },
    })
    expect(exhausted?.target).toMatchObject({ source: "configured", attempt: 0 })
    expect(exhausted?.target?.info.id as string).toBe("cheap")
  })

  test("defaults escalation to automatic quality selection and falls back when the target is unavailable", () => {
    const routing = decodeRouting({
      critic: "auto",
      auto: { strategy: "economy" },
      escalation: { maxAttempts: 1 },
    })
    expect(ModelRouting.evaluate({ role: "critic", routing, available })?.target?.info.id as string).toBe("cheap")
    const escalated = ModelRouting.evaluate({
      role: "critic",
      routing,
      available,
      state: { failures: 1, escalatedAttempts: 0 },
    })
    expect(escalated?.target).toMatchObject({ source: "escalated", attempt: 1 })
    expect(escalated?.target?.info.id as string).toBe("premium")

    const missing = decodeRouting({
      worker: "test/cheap",
      escalation: { worker: "missing/model", maxAttempts: 1 },
    })
    const fallback = ModelRouting.evaluate({
      role: "worker",
      routing: missing,
      available,
      state: { failures: 1, escalatedAttempts: 0 },
    })
    expect(fallback?.target).toMatchObject({ source: "configured" })
    expect(fallback?.target?.info.id as string).toBe("cheap")
    expect(fallback?.reason).toContain("escalation target unavailable")

    const disabled = decodeRouting({
      worker: "test/cheap",
      escalation: { enabled: false, worker: "test/premium" },
    })
    expect(
      ModelRouting.evaluate({
        role: "worker",
        routing: disabled,
        available,
        state: { failures: 5, escalatedAttempts: 0 },
      })?.target,
    ).toMatchObject({ source: "configured" })
  })

  test("tracks failure streaks through the escalation state helpers", () => {
    const routing = decodeRouting({ escalation: { afterFailures: 2, maxAttempts: 1 } })
    let state = ModelRouting.escalationInitial
    expect(ModelRouting.escalationActive(state, routing.escalation)).toBe(false)
    state = ModelRouting.recordFailure(state)
    expect(ModelRouting.escalationActive(state, routing.escalation)).toBe(false)
    state = ModelRouting.recordFailure(state)
    expect(ModelRouting.escalationActive(state, routing.escalation)).toBe(true)
    state = { ...state, escalatedAttempts: 1 }
    expect(ModelRouting.escalationActive(state, routing.escalation)).toBe(false)
    expect(ModelRouting.escalationActive(ModelRouting.recordSuccess(), routing.escalation)).toBe(false)
  })
})

describe("ModelRouting configuration", () => {
  test("parseInline preserves routing through config normalization", () => {
    const parsed = Config.parseInline(
      JSON.stringify({
        routing: {
          worker: "test/standard",
          critic: "auto",
          auto: { strategy: "economy", capabilities: ["tools"], maxCost: 10 },
          escalation: { afterFailures: 2, maxAttempts: 3, worker: "test/premium" },
        },
      }),
    )
    expect(parsed._tag).toBe("Some")
    if (parsed._tag !== "Some") return
    expect(JSON.parse(JSON.stringify(parsed.value.info.routing))).toEqual({
      worker: { providerID: "test", model: "standard" },
      critic: "auto",
      auto: { strategy: "economy", capabilities: ["tools"], maxCost: 10 },
      escalation: {
        afterFailures: 2,
        maxAttempts: 3,
        worker: { providerID: "test", model: "premium" },
      },
    })
  })
})

const locationRef = Location.Ref.make({ directory: AbsolutePath.make("test") })
const session = Session.Info.make({
  id: Session.ID.make("ses_routing"),
  projectID: Project.ID.global,
  title: "routing",
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: locationRef,
})

const documentFor = (routing: Record<string, unknown>) =>
  new Document({
    type: "document",
    info: Schema.decodeUnknownSync(ConfigInfo)({ routing }),
  })

const layerFor = (routing: Record<string, unknown>) => {
  const availableModels = [cheap, standard, premium]
  return AppNodeBuilder.build(LayerNode.group([ModelRouting.node]), [
    Config.node.replace(Config.testLayer([documentFor(routing)])),
    Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed(availableModels) })),
    Bus.node.replace(Layer.mock(Bus.Service, { listen: () => Effect.succeed(Effect.void) })),
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location(locationRef)))),
  ])
}

it.effect("ModelRouting.Service routes worker steps and bounds escalated attempts", () => {
  const layer = layerFor({
    worker: "test/cheap",
    escalation: { worker: "test/premium", afterFailures: 1, maxAttempts: 2 },
  })
  return Effect.gen(function* () {
    const routing = yield* ModelRouting.Service
    const request = { kind: "primary" as const, agent: build }
    const first = yield* routing.route({ session, request })
    expect(first?.role).toBe("worker")
    expect(first?.target?.source).toBe("configured")
    expect(first?.target?.ref.id as string).toBe("cheap")

    yield* routing.recordFailure(session.id, "worker")
    const escalated = yield* routing.route({ session, request })
    expect(escalated?.target).toMatchObject({ source: "escalated", attempt: 1 })
    expect(escalated?.target?.ref.id as string).toBe("premium")

    const second = yield* routing.route({ session, request })
    expect(second?.target).toMatchObject({ source: "escalated", attempt: 2 })

    const exhausted = yield* routing.route({ session, request })
    expect(exhausted?.target?.source).toBe("configured")
    expect(exhausted?.target?.ref.id as string).toBe("cheap")

    yield* routing.recordSuccess(session.id, "worker")
    expect((yield* routing.state(session.id, "worker")).failures).toBe(0)
  }).pipe(Effect.provide(layer))
})
