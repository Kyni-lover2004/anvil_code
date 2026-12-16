import { describe, expect, test } from "bun:test"
import { PrLoopLogic } from "@opencode/core/pr-loop"

const base = {
  number: 42,
  url: "https://github.com/acme/repo/pull/42",
  title: "Fix the widget",
  state: "OPEN",
  isDraft: false,
  headRefName: "fix/widget",
  headRefOid: "abcdef1234567890",
  baseRefName: "main",
  mergeable: "MERGEABLE",
  reviewDecision: "",
  statusCheckRollup: [
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/acme/repo/actions/runs/99/job/1" },
  ],
  reviews: [],
  comments: [],
}

describe("PR loop logic", () => {
  test("normalizes checks and detects passing state", () => {
    const snapshot = PrLoopLogic.parseSnapshot(base)
    expect(snapshot.passing.map((check) => check.name)).toEqual(["test"])
    expect(snapshot.failing).toEqual([])
    expect(snapshot.pending).toEqual([])
    const decision = PrLoopLogic.decide({ snapshot, feedback: [], state: { rounds: 0, maxRounds: 5 } })
    expect(decision.kind).toBe("done")
  })

  test("schedules a fix for failing checks with log excerpt", () => {
    const snapshot = PrLoopLogic.parseSnapshot({
      ...base,
      statusCheckRollup: [
        { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/acme/repo/actions/runs/123/job/2" },
      ],
    })
    const decision = PrLoopLogic.decide({
      snapshot,
      feedback: [],
      state: { rounds: 0, maxRounds: 5 },
      logs: { lint: "error: missing semicolon" },
    })
    expect(decision.kind).toBe("fix")
    if (decision.kind !== "fix") return
    expect(decision.stalls).toBe(0)
    expect(decision.prompt).toContain("Failing checks:")
    expect(decision.prompt).toContain("error: missing semicolon")
    expect(decision.prompt).toContain("gh pr checks --watch")
    expect(PrLoopLogic.extractRunId(snapshot.failing[0]?.url)).toBe("123")
  })

  test("waits for pending checks and pauses after too many polls", () => {
    const snapshot = PrLoopLogic.parseSnapshot({
      ...base,
      statusCheckRollup: [{ __typename: "CheckRun", name: "build", status: "IN_PROGRESS", conclusion: "" }],
    })
    expect(PrLoopLogic.decide({ snapshot, feedback: [], state: { rounds: 0, maxRounds: 5 } })).toMatchObject({ kind: "wait" })
    const paused = PrLoopLogic.decide({
      snapshot,
      feedback: [],
      state: { rounds: 0, maxRounds: 5, polls: PrLoopLogic.MAX_POLLS },
    })
    expect(paused.kind).toBe("pause")
  })

  test("stops after repeated identical failures on the same commit", () => {
    const snapshot = PrLoopLogic.parseSnapshot({
      ...base,
      statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }],
    })
    const first = PrLoopLogic.decide({ snapshot, feedback: [], state: { rounds: 0, maxRounds: 5 } })
    expect(first.kind).toBe("fix")
    if (first.kind !== "fix") return
    const second = PrLoopLogic.decide({
      snapshot,
      feedback: [],
      state: { rounds: 1, maxRounds: 5, stalls: first.stalls, lastSignature: first.signature },
    })
    expect(second.kind).toBe("fix")
    if (second.kind !== "fix") return
    const third = PrLoopLogic.decide({
      snapshot,
      feedback: [],
      state: { rounds: 2, maxRounds: 5, stalls: second.stalls, lastSignature: second.signature },
    })
    expect(third.kind).toBe("pause")
  })

  test("feeds new review comments into the fix prompt", () => {
    const snapshot = PrLoopLogic.parseSnapshot({
      ...base,
      reviews: [{ author: { login: "rev" }, state: "CHANGES_REQUESTED", body: "Please rename foo.", submittedAt: "2026-12-16T10:00:00Z" }],
      comments: [{ author: { login: "alice" }, body: "Old note", createdAt: "2026-12-16T09:00:00Z" }],
    })
    const notes = PrLoopLogic.feedback(snapshot, Date.parse("2026-12-16T09:30:00Z"))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("Please rename foo.")
    const decision = PrLoopLogic.decide({ snapshot, feedback: notes, state: { rounds: 0, maxRounds: 5 } })
    expect(decision.kind).toBe("fix")
    if (decision.kind !== "fix") return
    expect(decision.prompt).toContain("Please rename foo.")
    expect(decision.feedback).toBe(true)
  })

  test("handles merged and round-limited PRs", () => {
    const merged = PrLoopLogic.parseSnapshot({ ...base, state: "MERGED" })
    expect(PrLoopLogic.decide({ snapshot: merged, feedback: [], state: { rounds: 0, maxRounds: 5 } })).toMatchObject({ kind: "done" })
    const failing = PrLoopLogic.parseSnapshot({
      ...base,
      statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }],
    })
    expect(PrLoopLogic.decide({ snapshot: failing, feedback: [], state: { rounds: 5, maxRounds: 5 } }).kind).toBe("pause")
    expect(PrLoopLogic.parseSnapshot({ ...base, statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "FAILURE", targetUrl: "https://x" }] }).failing[0]?.name).toBe("ci")
  })
})
