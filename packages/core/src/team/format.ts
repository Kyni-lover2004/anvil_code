import { ToolFailure } from "@opencode/ai/effect"
import type { RunState, RunSummary } from "./schema.js"

export const CONTENT_OUTPUT_CHARS = 4_000

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string")
    return error.message
  return String(error)
}

export function asToolFailure(error: unknown): ToolFailure {
  if (error instanceof ToolFailure) return error
  return new ToolFailure({ message: errorMessage(error), error })
}

export function clip(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n")
}

export function renderRun(state: RunState): string {
  const lines = [
    `Team run ${state.id} (${state.mode}): ${state.status}`,
    `Prompt: ${clip(state.prompt.replace(/\s+/g, " ").trim(), 200)}`,
    `Config: concurrency ${state.config.concurrency}, timeoutMs ${state.config.timeoutMs}, maxRounds ${state.config.maxRounds}`,
    "Workers:",
  ]
  for (const worker of state.workers) {
    const meta = [worker.agent, worker.model].filter((item): item is string => item !== undefined).join(", ")
    lines.push(
      `- ${worker.name} (${meta}): ${worker.status}${worker.rounds > 0 ? ` [round ${worker.rounds}]` : ""}${worker.sessionID ? ` [session ${worker.sessionID}]` : ""}`,
    )
    if (worker.error !== undefined) lines.push(`  error: ${worker.error}`)
    if (worker.output !== undefined) lines.push(`  output:\n${indent(clip(worker.output, CONTENT_OUTPUT_CHARS))}`)
  }
  if (state.judge !== undefined) {
    const meta = [state.judge.agent, state.judge.model].filter((item): item is string => item !== undefined).join(", ")
    lines.push(
      `Judge (${meta}): ${state.judge.status}${state.judge.winner ? ` — winner ${state.judge.winner}` : ""}`,
    )
    if (state.judge.reason !== undefined) lines.push(`  reason: ${state.judge.reason}`)
    if (state.judge.error !== undefined) lines.push(`  error: ${state.judge.error}`)
    if (state.judge.output !== undefined && state.judge.status === "failed")
      lines.push(`  output:\n${indent(clip(state.judge.output, CONTENT_OUTPUT_CHARS))}`)
  }
  if (state.synthesizer !== undefined) {
    const meta = [state.synthesizer.agent, state.synthesizer.model]
      .filter((item): item is string => item !== undefined)
      .join(", ")
    lines.push(`Synthesizer (${meta}): ${state.synthesizer.status}`)
    if (state.synthesizer.error !== undefined) lines.push(`  error: ${state.synthesizer.error}`)
    if (state.synthesizer.output !== undefined)
      lines.push(`  output:\n${indent(clip(state.synthesizer.output, CONTENT_OUTPUT_CHARS))}`)
  }
  if (state.selected !== undefined)
    lines.push(`Selected: ${state.selected.worker} — ${state.selected.reason}`)
  if (state.result !== undefined) lines.push(`Result:\n${indent(clip(state.result, CONTENT_OUTPUT_CHARS))}`)
  if (state.error !== undefined) lines.push(`Error: ${state.error}`)
  return lines.join("\n")
}

export function renderSummary(run: RunSummary): string {
  const workers = run.workers.map((worker) => `${worker.name}:${worker.status}`).join(", ")
  const selected = run.selected === undefined ? "" : ` — selected ${run.selected.worker}`
  const error = run.error === undefined ? "" : ` — ${run.error}`
  return `${run.id} [${run.mode}] ${run.status} — ${workers}${selected}${error}`
}
