export * as PrLoopLogic from "./pr-loop.js"

/** Pure PR/CI loop logic: normalize `gh pr view --json` output and choose the next loop step. */

export interface Check {
  readonly name: string
  readonly status: string
  readonly conclusion: string
  readonly url?: string
  readonly workflow?: string
}

export interface Review {
  readonly author: string
  readonly state: string
  readonly body: string
  readonly at: number
}

export interface Comment {
  readonly author: string
  readonly body: string
  readonly at: number
}

export interface PrSnapshot {
  readonly number: number
  readonly url: string
  readonly title: string
  readonly state: string
  readonly draft: boolean
  readonly headRefName: string
  readonly headRefOid: string
  readonly baseRefName: string
  readonly mergeable: string
  readonly reviewDecision: string
  readonly checks: readonly Check[]
  readonly failing: readonly Check[]
  readonly pending: readonly Check[]
  readonly passing: readonly Check[]
  readonly reviews: readonly Review[]
  readonly comments: readonly Comment[]
}

export type Decision =
  | { readonly kind: "done"; readonly reason: string }
  | { readonly kind: "pause"; readonly reason: string }
  | { readonly kind: "wait"; readonly reason: string; readonly pending: number }
  | {
      readonly kind: "fix"
      readonly reason: string
      readonly signature: string
      readonly prompt: string
      readonly stalls: number
      readonly feedback: boolean
    }

export interface DecisionState {
  readonly rounds: number
  readonly maxRounds: number
  readonly stalls?: number
  readonly polls?: number
  readonly maxPolls?: number
  readonly lastSignature?: string
}

export const MAX_STALLS = 2
export const MAX_POLLS = 80
export const MAX_LOG_CHARS = 6_000
export const MAX_TOTAL_LOG_CHARS = 12_000
export const MAX_FEEDBACK_ITEMS = 5
export const MAX_FEEDBACK_CHARS = 1_500

const FAILED = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR", "CANCELLED", "STALE"])
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"])

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const text = (value: unknown) => (typeof value === "string" ? value : "")

const upper = (value: unknown) => text(value).trim().toUpperCase()

const items = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

const authorOf = (value: unknown) => {
  const entry = record(value)
  return text(record(entry?.author)?.login) || text(entry?.author) || "unknown"
}

const timeOf = (value: unknown) => {
  const raw = text(value)
  const parsed = raw === "" ? Number.NaN : Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

function parseCheck(value: unknown): Check | undefined {
  const entry = record(value)
  if (!entry) return undefined
  const kind = text(entry.__typename)
  if (kind === "StatusContext") {
    const state = upper(entry.state)
    const status = state === "PENDING" || state === "EXPECTED" || state === "" ? "PENDING" : "COMPLETED"
    const conclusion = state === "SUCCESS" ? "SUCCESS" : status === "PENDING" ? "" : state
    const url = text(entry.targetUrl) || undefined
    return {
      name: text(entry.context) || "status",
      status,
      conclusion,
      ...(url ? { url } : {}),
    }
  }
  const conclusion = upper(entry.conclusion)
  const status = upper(entry.status) || (conclusion ? "COMPLETED" : "PENDING")
  const url = text(entry.detailsUrl) || text(entry.link) || undefined
  const workflow = text(entry.workflowName) || undefined
  const name = text(entry.name) || workflow || text(entry.context) || "check"
  return {
    name,
    status,
    conclusion,
    ...(url ? { url } : {}),
    ...(workflow ? { workflow } : {}),
  }
}

function sortChecks(checks: readonly Check[]) {
  return [...checks].sort((a, b) => a.name.localeCompare(b.name) || a.conclusion.localeCompare(b.conclusion))
}

/** Validates and normalizes the JSON printed by `gh pr view --json ...`. Throws on a payload without a PR number. */
export function parseSnapshot(raw: unknown): PrSnapshot {
  const entry = record(raw)
  if (!entry) throw new Error("Unexpected GitHub pull request payload")
  const number = Number(entry.number)
  if (!Number.isFinite(number)) throw new Error("GitHub pull request payload has no number")
  const checks = items(entry.statusCheckRollup)
    .map(parseCheck)
    .filter((check): check is Check => check !== undefined)
  const failing: Check[] = []
  const pending: Check[] = []
  const passing: Check[] = []
  for (const check of checks) {
    if (check.status !== "COMPLETED") pending.push(check)
    else if (FAILED.has(check.conclusion)) failing.push(check)
    else if (PASSED.has(check.conclusion)) passing.push(check)
    else if (check.conclusion === "") pending.push(check)
    else failing.push(check)
  }
  const reviews = items(entry.reviews).flatMap((item): Review[] => {
    const review = record(item)
    if (!review) return []
    return [
      {
        author: authorOf(review),
        state: upper(review.state),
        body: text(review.body),
        at: timeOf(review.submittedAt),
      },
    ]
  })
  const comments = items(entry.comments).flatMap((item): Comment[] => {
    const comment = record(item)
    if (!comment) return []
    return [{ author: authorOf(comment), body: text(comment.body), at: timeOf(comment.createdAt) }]
  })
  return {
    number,
    url: text(entry.url),
    title: text(entry.title),
    state: upper(entry.state) || "OPEN",
    draft: entry.isDraft === true,
    headRefName: text(entry.headRefName),
    headRefOid: text(entry.headRefOid),
    baseRefName: text(entry.baseRefName),
    mergeable: upper(entry.mergeable),
    reviewDecision: upper(entry.reviewDecision),
    checks,
    failing: sortChecks(failing),
    pending: sortChecks(pending),
    passing: sortChecks(passing),
    reviews,
    comments,
  }
}

const clip = (value: string, max: number) =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`

/** Blocking review feedback newer than `since` (epoch ms): change requests plus issue comments. */
export function feedback(snapshot: PrSnapshot, since: number) {
  const lines: { at: number; text: string }[] = []
  for (const review of snapshot.reviews) {
    if (review.state !== "CHANGES_REQUESTED" || review.at <= since) continue
    const body = review.body.trim()
    lines.push({
      at: review.at,
      text: body
        ? `Review by @${review.author} (CHANGES_REQUESTED): ${clip(body, MAX_FEEDBACK_CHARS)}`
        : `Review by @${review.author} requested changes (no written comment).`,
    })
  }
  for (const comment of snapshot.comments) {
    if (since <= 0 || comment.at <= since) continue
    const body = comment.body.trim()
    if (!body) continue
    lines.push({ at: comment.at, text: `Comment by @${comment.author}: ${clip(body, MAX_FEEDBACK_CHARS)}` })
  }
  return lines
    .toSorted((a, b) => a.at - b.at)
    .slice(-MAX_FEEDBACK_ITEMS)
    .map((line) => line.text)
}

/** GitHub Actions run ID from a check's details/target URL, when it points at one. */
export function extractRunId(url: string | undefined) {
  if (!url) return undefined
  return /\/actions\/runs\/(\d+)/u.exec(url)?.[1]
}

/** Stable short fingerprint (FNV-1a) for stall detection. */
export function hash(value: string) {
  let result = 0x811c9dc5
  for (let index = 0; index < value.length; index++) {
    result ^= value.charCodeAt(index)
    result = Math.imul(result, 0x01000193) >>> 0
  }
  return result.toString(16).padStart(8, "0")
}

function checkLine(check: Check) {
  const label = check.conclusion || check.status || "UNKNOWN"
  return `- ${check.name} (${label})${check.url ? ` — ${check.url}` : ""}`
}

function logBlock(failing: readonly Check[], logs: Readonly<Record<string, string>> | undefined) {
  if (!logs) return ""
  const sections: string[] = []
  let budget = MAX_TOTAL_LOG_CHARS
  for (const check of failing) {
    const raw = logs[check.name]?.trim()
    if (!raw || budget <= 0) continue
    const clipped = clip(raw, Math.min(MAX_LOG_CHARS, budget))
    budget -= clipped.length
    sections.push(`Log excerpt for "${check.name}":\n\`\`\`\n${clipped}\n\`\`\``)
  }
  return sections.join("\n\n")
}

/** Builds the continuation message for one fix round. */
export function fixPrompt(input: {
  readonly snapshot: PrSnapshot
  readonly failing: readonly Check[]
  readonly feedback: readonly string[]
  readonly logs?: Readonly<Record<string, string>>
}) {
  const { snapshot, failing, feedback: notes, logs } = input
  const parts = [
    `PR #${snapshot.number} "${snapshot.title}" (${snapshot.url}) is on branch ${snapshot.headRefName || "(detached)"} at ${snapshot.headRefOid ? snapshot.headRefOid.slice(0, 12) : "unknown SHA"}.`,
  ]
  if (failing.length > 0) parts.push(`Failing checks:\n${failing.map(checkLine).join("\n")}`)
  const blocks = logBlock(failing, logs)
  if (blocks) parts.push(blocks)
  if (notes.length > 0) parts.push(`Review feedback to address:\n${notes.map((note) => `- ${note}`).join("\n")}`)
  parts.push(
    [
      "Fix the failures above in this repository:",
      "- Inspect the failing logs and the changed files; make the smallest correct change.",
      "- Run the relevant tests or checks locally before pushing.",
      "- Commit and push to the PR branch so CI re-runs for the new head commit.",
      "- Do not force-push, do not disable or skip checks, and do not weaken CI configuration unless the configuration itself is the bug.",
      "- Do not wait for CI in a shell (no `gh pr checks --watch`, `gh run watch` or long sleeps); the PR loop re-checks after you finish.",
      "- When done, end your turn with a short summary of what you changed.",
    ].join("\n"),
  )
  return parts.join("\n\n")
}

/** Chooses what the PR loop should do from the latest snapshot and its round counters. */
export function decide(input: {
  readonly snapshot: PrSnapshot
  readonly feedback: readonly string[]
  readonly state: DecisionState
  readonly logs?: Readonly<Record<string, string>>
}): Decision {
  const { snapshot, state } = input
  const notes = input.feedback
  if (snapshot.state === "MERGED") return { kind: "done", reason: `PR #${snapshot.number} is merged.` }
  if (snapshot.state === "CLOSED") return { kind: "done", reason: `PR #${snapshot.number} was closed without merging.` }

  if (snapshot.failing.length > 0 || notes.length > 0) {
    if (state.rounds >= state.maxRounds)
      return { kind: "pause", reason: `Reached the limit of ${state.maxRounds} rounds.` }
    const failingSignature = sortChecks(snapshot.failing)
      .map((check) => `${check.name}=${check.conclusion}`)
      .join(",")
    const signature = `${snapshot.headRefOid}|failing:${failingSignature}|feedback:${hash(notes.join("\n"))}`
    const stalled = state.lastSignature === signature
    const stalls = stalled ? (state.stalls ?? 0) + 1 : 0
    const reason =
      snapshot.failing.length > 0
        ? `${snapshot.failing.length} failing check(s): ${snapshot.failing.map((check) => check.name).join(", ")}`
        : `review feedback (${notes.length} item(s))`
    if (stalls >= MAX_STALLS)
      return {
        kind: "pause",
        reason: `No progress after ${MAX_STALLS} attempts on the same commit and failures (${reason}).`,
      }
    return {
      kind: "fix",
      reason,
      signature,
      prompt: fixPrompt({ snapshot, failing: snapshot.failing, feedback: notes, logs: input.logs }),
      stalls,
      feedback: notes.length > 0,
    }
  }

  if (snapshot.pending.length > 0 || snapshot.checks.length === 0) {
    const polls = state.polls ?? 0
    const maxPolls = state.maxPolls ?? MAX_POLLS
    if (polls >= maxPolls)
      return {
        kind: "pause",
        reason:
          snapshot.pending.length > 0
            ? `CI checks were still running after ${polls} checks: ${snapshot.pending.map((check) => check.name).join(", ")}.`
            : `No CI checks were reported after ${polls} checks.`,
      }
    return {
      kind: "wait",
      reason:
        snapshot.pending.length > 0
          ? `${snapshot.pending.length} check(s) still running: ${snapshot.pending.map((check) => check.name).join(", ")}`
          : "No CI checks reported yet",
      pending: snapshot.pending.length,
    }
  }

  const reviewNote =
    snapshot.reviewDecision === "CHANGES_REQUESTED"
      ? " Review decision is still CHANGES_REQUESTED with no new comments."
      : ""
  return { kind: "done", reason: `All ${snapshot.passing.length} check(s) passed.${reviewNote}` }
}
