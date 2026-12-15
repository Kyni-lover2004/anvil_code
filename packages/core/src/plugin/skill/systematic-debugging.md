# Systematic Debugging

Use for a failing test, unexpected output, crash, regression, or flaky behavior. The goal is to identify the mechanism, not to silence the symptom.

1. **Capture the failure.** Record the exact command, input, environment, expected behavior, observed behavior, and first relevant error. Preserve the current worktree; inspect `git status` before touching files. Reproduce once through the normal entry point. For intermittent failures, record how often they occur and what changes between runs.
2. **Bound the fault.** Trace data from its input to the failing output. Check the first incorrect value, not just the last exception. Compare a working and failing case; bisect layers or inputs one at a time. Read implementations, tests, and relevant history before changing code. If reproduction is costly, build a small isolated fixture that exercises the same boundary.
3. **State a falsifiable hypothesis.** Write what mechanism explains the observation and what measurement would disprove it. Inspect logs, state, return values, or a targeted trace at that boundary. Avoid speculative edits or changing several variables at once.
4. **Fix the cause.** Change the narrowest ownership point. Add a regression test that fails for the original bug and passes after the fix; cover an error path when the fault involves failure handling. Remove temporary probes and test-only debug code.
5. **Verify the path.** Re-run the reproducer, then relevant neighboring tests, typecheck/build, and lint for the owning package. Inspect the final diff for unrelated changes. If reproduction remains impossible, describe the evidence and uncertainty instead of calling the bug fixed.

When a test fails after your change, determine whether the implementation or the test's expectation is wrong by checking the actual contract. Never rewrite an expectation merely to make a test green.
