import { Schema } from "effect"
import { optional } from "@opencode/schema/schema"

export const MAX_WORKERS = 16
export const MAX_CONCURRENCY = 16
export const DEFAULT_CONCURRENCY = 4
export const DEFAULT_TIMEOUT_MS = 300_000
export const MAX_TIMEOUT_MS = 3_600_000
export const DEFAULT_MAX_ROUNDS = 1
export const MAX_ROUNDS = 10
export const MAX_PROMPT_CHARS = 50_000
export const MAX_NAME_CHARS = 64
export const MAX_BESTOFN = 16
export const DEFAULT_BESTOFN = 3

export const RunID = Schema.String.pipe(Schema.brand("Team.RunID"))
export type RunID = typeof RunID.Type

export const Mode = Schema.Literals(["team", "best_of_n"])
export type Mode = typeof Mode.Type

export const RunStatus = Schema.Literals(["running", "completed", "partial", "failed", "cancelled"])
export type RunStatus = typeof RunStatus.Type

export const WorkerStatus = Schema.Literals([
  "queued",
  "running",
  "completed",
  "failed",
  "timed_out",
  "cancelled",
])
export type WorkerStatus = typeof WorkerStatus.Type

export const AuxStatus = Schema.Literals(["pending", "running", "completed", "failed", "timed_out", "cancelled"])
export type AuxStatus = typeof AuxStatus.Type

export const WorkerInput = Schema.Struct({
  name: optional(Schema.String).annotate({
    description: "Unique worker name used in results and judge verdicts. Defaults to worker-1, worker-2, ...",
  }),
  agent: optional(Schema.String).annotate({
    description: "Subagent to run this worker. Defaults to general. Must not be a primary agent.",
  }),
  model: optional(Schema.String).annotate({
    description: 'Chat model override as "providerID/modelID" or "providerID/modelID#variant".',
  }),
  variant: optional(Schema.String).annotate({
    description: "Model variant override. Must be available on the worker's resolved model.",
  }),
})
export type WorkerInput = typeof WorkerInput.Type

export const SubagentInput = Schema.Struct({
  agent: optional(Schema.String).annotate({
    description: "Subagent to use. Defaults to general. Must not be a primary agent.",
  }),
  model: optional(Schema.String).annotate({
    description: 'Chat model override as "providerID/modelID" or "providerID/modelID#variant".',
  }),
  variant: optional(Schema.String).annotate({
    description: "Model variant override. Must be available on the resolved model.",
  }),
})
export type SubagentInput = typeof SubagentInput.Type

export const TeamRunInput = Schema.Struct({
  prompt: Schema.String.annotate({ description: "Shared task prompt sent to every worker." }),
  workers: Schema.Array(WorkerInput).annotate({
    description:
      "Workers to run in parallel waves. Each worker gets the shared prompt and may override its agent, model, and variant.",
  }),
  judge: optional(SubagentInput).annotate({
    description:
      "Optional judge subagent. It picks the winning completed worker and must answer with JSON containing winner and reason.",
  }),
  synthesizer: optional(SubagentInput).annotate({
    description: "Optional synthesizer subagent. It merges the completed worker outputs into one final answer.",
  }),
  concurrency: optional(Schema.Int).annotate({
    description: "Maximum workers running at once (1-16). Defaults to min(4, number of workers).",
  }),
  timeoutMs: optional(Schema.Int).annotate({
    description: "Per-subagent timeout in milliseconds (1-3600000). Defaults to 300000.",
  }),
  maxRounds: optional(Schema.Int).annotate({
    description: "Maximum worker waves. Failed or timed-out workers are retried in later waves (1-10). Defaults to 1.",
  }),
})
export type TeamRunInput = typeof TeamRunInput.Type

export const BestOfNInput = Schema.Struct({
  prompt: Schema.String.annotate({ description: "Shared task prompt sent to every candidate." }),
  n: optional(Schema.Int).annotate({
    description: "Number of candidates (2-16). Defaults to 3 unless workers are supplied.",
  }),
  workers: optional(Schema.Array(WorkerInput)).annotate({
    description: "Optional per-candidate agent, model, variant, or name overrides. Its length must equal n when both are set.",
  }),
  agent: optional(Schema.String).annotate({
    description: "Default subagent for candidates (default general). Per-candidate worker entries override it.",
  }),
  model: optional(Schema.String).annotate({
    description: 'Default chat model for candidates as "providerID/modelID" or "providerID/modelID#variant".',
  }),
  variant: optional(Schema.String).annotate({
    description: "Default model variant for candidates that do not override the model.",
  }),
  judge: optional(SubagentInput).annotate({
    description: "Optional judge subagent to pick the winning candidate. Without it the first completed candidate is selected.",
  }),
  synthesizer: optional(SubagentInput).annotate({
    description: "Optional synthesizer subagent to merge completed candidate outputs into one final answer.",
  }),
  concurrency: optional(Schema.Int).annotate({
    description: "Maximum candidates running at once (1-16). Defaults to min(4, n).",
  }),
  timeoutMs: optional(Schema.Int).annotate({
    description: "Per-subagent timeout in milliseconds (1-3600000). Defaults to 300000.",
  }),
  maxRounds: optional(Schema.Int).annotate({
    description: "Maximum candidate waves. Failed or timed-out candidates are retried in later waves (1-10). Defaults to 1.",
  }),
})
export type BestOfNInput = typeof BestOfNInput.Type

export const StatusInput = Schema.Struct({
  id: optional(Schema.String).annotate({
    description: "Team run id. Omit to list this session's recent runs.",
  }),
})

export const CancelInput = Schema.Struct({
  id: Schema.String.annotate({ description: "Team run id to cancel." }),
})

export const WorkerResult = Schema.Struct({
  name: Schema.String,
  agent: Schema.String,
  model: optional(Schema.String),
  status: WorkerStatus,
  sessionID: optional(Schema.String),
  output: optional(Schema.String),
  error: optional(Schema.String),
  rounds: Schema.Number,
  startedAt: optional(Schema.Number),
  completedAt: optional(Schema.Number),
})
export type WorkerResult = typeof WorkerResult.Type

export const JudgeResult = Schema.Struct({
  status: AuxStatus,
  agent: Schema.String,
  model: optional(Schema.String),
  sessionID: optional(Schema.String),
  output: optional(Schema.String),
  winner: optional(Schema.String),
  reason: optional(Schema.String),
  error: optional(Schema.String),
  startedAt: optional(Schema.Number),
  completedAt: optional(Schema.Number),
})
export type JudgeResult = typeof JudgeResult.Type

export const SynthesizerResult = Schema.Struct({
  status: AuxStatus,
  agent: Schema.String,
  model: optional(Schema.String),
  sessionID: optional(Schema.String),
  output: optional(Schema.String),
  error: optional(Schema.String),
  startedAt: optional(Schema.Number),
  completedAt: optional(Schema.Number),
})
export type SynthesizerResult = typeof SynthesizerResult.Type

export const Selection = Schema.Struct({
  worker: Schema.String,
  reason: Schema.String,
})

export const RunConfig = Schema.Struct({
  concurrency: Schema.Number,
  timeoutMs: Schema.Number,
  maxRounds: Schema.Number,
})

export const RunState = Schema.Struct({
  id: RunID,
  mode: Mode,
  sessionID: Schema.String,
  prompt: Schema.String,
  status: RunStatus,
  boot: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  completedAt: optional(Schema.Number),
  config: RunConfig,
  workers: Schema.Array(WorkerResult),
  judge: optional(JudgeResult),
  synthesizer: optional(SynthesizerResult),
  selected: optional(Selection),
  result: optional(Schema.String),
  error: optional(Schema.String),
}).annotate({ identifier: "Team.RunState" })
export type RunState = typeof RunState.Type

export const RunSummary = Schema.Struct({
  id: RunID,
  mode: Mode,
  prompt: Schema.String,
  status: RunStatus,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  completedAt: optional(Schema.Number),
  workers: Schema.Array(Schema.Struct({ name: Schema.String, status: WorkerStatus })),
  selected: optional(Selection),
  result: optional(Schema.String),
  error: optional(Schema.String),
})
export type RunSummary = typeof RunSummary.Type

export const StatusOutput = Schema.Struct({
  runs: Schema.Array(RunSummary),
  run: optional(RunState),
})
export type StatusOutput = typeof StatusOutput.Type

export const decodeRunState = Schema.decodeUnknownOption(RunState)
