# Systematic Debugging

1. Reproduce deterministically and capture the exact failing input, output, and stack/exit code.
2. Isolate the boundary via binary search (`grep`, logs, minimal test) — trace where expected state diverges from actual.
3. Inspect recent diffs/config (`git diff`, env, paths) before guessing; check assumptions with `read` / `diagnostics`.
4. Fix the root cause cleanly (avoid symptom-hiding try/catch or hardcoded special cases).
5. Add a targeted regression test and verify both it and adjacent tests pass.
