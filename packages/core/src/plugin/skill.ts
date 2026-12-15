/// <reference path="../markdown.d.ts" />

export * as SkillPlugin from "./skill.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Document } from "@opencode/schema/config"
import { Effect } from "effect"
import { AbsolutePath } from "../schema.js"
import { Skill } from "../skill.js"
import { Config } from "../config.js"
import { Environment } from "../environment/index.js"
import { Flag } from "../flag.js"
import { Global } from "@opencode/util/global"
import os from "os"
import opencodeContent from "./skill/opencode.md" with { type: "text" }
import reportContent from "./skill/report.md" with { type: "text" }
import apiContent from "./skill/opencode-api.md" with { type: "text" }
import debuggingContent from "./skill/systematic-debugging.md" with { type: "text" }
import verificationContent from "./skill/verification-before-done.md" with { type: "text" }
import reviewContent from "./skill/code-review.md" with { type: "text" }
import commitContent from "./skill/git-commit.md" with { type: "text" }
import researchContent from "./skill/web-research.md" with { type: "text" }
import uiContent from "./skill/frontend-ui-check.md" with { type: "text" }
import { files } from "./skill/opencode/api.js"

export const OpencodeContent = opencodeContent
export const ReportContent = reportContent

export const OpencodeDescription =
  "Use for questions about Anvil Code: configuration, troubleshooting, plugins, integrations, SDK, clients, server, API, agents, commands, skills, tools, permissions, MCP, providers, models, themes, CLI, desktop and web apps."
const REPORT_DESCRIPTION =
  "Use when the user wants to report an Anvil Code issue or bug. Collect diagnostics, reproduction steps, and draft an issue for the appropriate repository."

const practical = [
  {
    id: "systematic-debugging",
    name: "Systematic Debugging",
    description: "Use when diagnosing a bug, failed test, intermittent error, or regression: reproduce and isolate the cause before editing code.",
    content: debuggingContent,
  },
  {
    id: "verification-before-done",
    name: "Verification Before Done",
    description: "Use before claiming a code change is complete: run the owning tests, build or typecheck, lint, and inspect the final diff.",
    content: verificationContent,
  },
  {
    id: "code-review",
    name: "Code Review & Security Check",
    description: "Use to review a patch for correctness, regressions, security vulnerabilities, secret leaks, injection paths, and races.",
    content: reviewContent,
  },
  {
    id: "git-commit",
    name: "Git Commit & Worktree Flow",
    description: "Use when asked to commit changes or isolate work in a branch or worktree; stage precise files and verify the resulting commit.",
    content: commitContent,
  },
  {
    id: "web-research",
    name: "Web Research",
    description: "Use for current facts, external documentation, citations, and cross-source web research; choose search, fetch, or browser by task.",
    content: researchContent,
  },
  {
    id: "frontend-ui-check",
    name: "Frontend UI Check",
    description: "Use to verify a web UI change in the in-app browser: rendered state, interactions, console, network, and before/after screenshots.",
    content: uiContent,
  },
] as const

export const Plugin = define({
  id: "opencode.skill",
  effect: Effect.fn(function* (ctx) {
    const reportContent = yield* reportContentWithDiagnostics(ctx.app)
    const environment = yield* Environment.Service
    // The API section and its files describe `opencode://` fetch, which only a local environment has.
    const api = environment.id === Environment.localID && (yield* Flag.enabled("opencode_api"))
    const skills = yield* Skill.Service
    // Skill.Service rather than ctx.skill, whose editor can't add a skill's files.
    yield* skills.transform((editor) => {
      editor.add(
        Skill.Info.make({
          id: Skill.ID.make("opencode"),
          name: Skill.Name.make("Anvil Code"),
          description: OpencodeDescription,
          path: AbsolutePath.make("skill://opencode/SKILL.md"),
          // With opencode:// fetch, its API section points there instead of the `opencode api` command.
          content: api
            ? OpencodeContent.replace(/## \[API\][^]*?(?=## \[Client\])/, `${apiContent}\n`)
            : OpencodeContent,
        }),
        api ? files : undefined,
      )
      editor.add(
        Skill.Info.make({
          id: Skill.ID.make("report"),
          name: Skill.Name.make("Report"),
          description: REPORT_DESCRIPTION,
          path: AbsolutePath.make("skill://report/SKILL.md"),
          content: reportContent,
        }),
      )
      for (const entry of practical)
        editor.add(
          Skill.Info.make({
            id: Skill.ID.make(entry.id),
            name: Skill.Name.make(entry.name),
            description: entry.description,
            path: AbsolutePath.make(`skill://${entry.id}/SKILL.md`),
            content: entry.content,
          }),
        )
    })
  }),
})

const reportContentWithDiagnostics = Effect.fn("SkillPlugin.reportContentWithDiagnostics")(function* (
  app: Context["app"],
) {
  const plugins = yield* configuredPlugins()
  // Under emulation on Windows ARM64, os.arch() reads x64 but PROCESSOR_IDENTIFIER still names the ARM host.
  const emulated =
    process.platform === "win32" && os.arch() === "x64" && process.env.PROCESSOR_IDENTIFIER?.startsWith("ARM")
  return [
    ReportContent,
    "",
    "## Runtime Diagnostics Snapshot",
    "",
    "These values were captured when the built-in report skill was registered. Verify them before publishing.",
    "",
    `- Anvil Code version: ${app.version}`,
    `- install/channel: ${app.channel}`,
    `- OS: ${os.type()} ${os.release()} (${os.platform()} ${os.arch()}${emulated ? ", emulated on ARM64" : ""})`,
    `- Terminal: ${terminal()}`,
    `- Shell: ${shell()}`,
    `- Active plugins: ${plugins.length === 0 ? "None found in config" : plugins.join(", ")}`,
    `- Log directory: ${Global.Path.log}`,
  ].join("\n")
})

const configuredPlugins = Effect.fn("SkillPlugin.configuredPlugins")(function* () {
  const config = yield* Config.Service
  return (yield* config.entries())
    .filter((entry): entry is Document => entry.type === "document")
    .flatMap((entry) => entry.info.plugins ?? [])
    .map((entry) => (typeof entry === "string" ? entry : entry.package))
    .toSorted()
})

function terminal() {
  return (
    [
      process.env.TERM_PROGRAM ? `TERM_PROGRAM=${process.env.TERM_PROGRAM}` : undefined,
      process.env.TERM ? `TERM=${process.env.TERM}` : undefined,
      process.env.COLORTERM ? `COLORTERM=${process.env.COLORTERM}` : undefined,
    ]
      .filter((item): item is string => item !== undefined)
      .join(", ") || "Unavailable: terminal environment variables are not set"
  )
}

function shell() {
  return (
    process.env.SHELL ??
    process.env.ComSpec ??
    process.env.COMSPEC ??
    "Unavailable: shell environment variable is not set"
  )
}
