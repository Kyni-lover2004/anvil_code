import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Config } from "../src/config.js"

const decode = Schema.decodeUnknownSync(Config.Info)

describe("ConfigRouting", () => {
  test("decodes role selections, automatic policy and escalation", () => {
    const config = decode({
      routing: {
        planner: "auto",
        worker: "openai/gpt-5#high",
        critic: { providerID: "anthropic", model: "claude-sonnet" },
        advisor: "auto",
        auto: {
          strategy: "economy",
          capabilities: ["tools"],
          maxCost: 5,
          minContext: 100000,
        },
        escalation: {
          enabled: true,
          afterFailures: 2,
          maxAttempts: 3,
          worker: "anthropic/claude-opus",
          advisor: "auto",
        },
      },
    })
    expect(JSON.parse(JSON.stringify(config.routing))).toEqual({
      planner: "auto",
      worker: { providerID: "openai", model: "gpt-5", variant: "high" },
      critic: { providerID: "anthropic", model: "claude-sonnet" },
      advisor: "auto",
      auto: {
        strategy: "economy",
        capabilities: ["tools"],
        maxCost: 5,
        minContext: 100000,
      },
      escalation: {
        enabled: true,
        afterFailures: 2,
        maxAttempts: 3,
        worker: { providerID: "anthropic", model: "claude-opus" },
        advisor: "auto",
      },
    })
  })

  test("round-trips automatic selections and rejects invalid routing values", () => {
    const input = {
      routing: {
        planner: "auto",
        worker: { providerID: "openai", model: "gpt-5", variant: "high" },
        auto: { strategy: "quality", capabilities: ["tools"] },
      },
    } as const
    const decoded = decode(input)
    expect(Schema.encodeSync(Config.Info)(decoded)).toEqual(input)

    expect(() => decode({ routing: { planner: "plain-name" } })).toThrow()
    expect(() => decode({ routing: { auto: { strategy: "fastest" } } })).toThrow()
    expect(() => decode({ routing: { auto: { maxCost: -1 } } })).toThrow()
    expect(() => decode({ routing: { escalation: { maxAttempts: 0 } } })).toThrow()
    expect(() => decode({ routing: { escalation: { afterFailures: 0 } } })).toThrow()
  })
})
