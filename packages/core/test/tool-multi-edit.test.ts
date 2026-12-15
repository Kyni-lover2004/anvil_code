import { expect, test } from "bun:test"
import { prepare } from "@opencode/core/tool/plugin/edit"

test("prepares ordered edits against the evolving buffer", () => {
  const first = prepare("alpha\nbeta\n", { path: "a.ts", oldString: "alpha", newString: "gamma" })
  if (first.text === undefined) throw new Error("first edit failed")
  const second = prepare(first.text, { path: "a.ts", oldString: "gamma\nbeta", newString: "delta\nbeta" })
  expect(second).toEqual({ text: "delta\nbeta\n", count: 1 })
  expect(prepare(first.text, { path: "a.ts", oldString: "missing", newString: "x" })).toMatchObject({
    error: "Could not find oldString",
  })
})

test("rejects ambiguous replacements without replaceAll", () => {
  expect(prepare("a a", { path: "a.ts", oldString: "a", newString: "b" })).toMatchObject({
    error: "Found 2 matches for oldString; add context or set replaceAll",
  })
  expect(prepare("a a", { path: "a.ts", oldString: "a", newString: "b", replaceAll: true })).toEqual({
    text: "b b",
    count: 2,
  })
})
