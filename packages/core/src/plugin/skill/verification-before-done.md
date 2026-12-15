# Verification Before Done

Use after the final edit, not before it. A passing check from an earlier revision is not evidence for the current tree.

1. Inspect `git diff` and `git status`. Separate your edits from pre-existing work, check for accidental files, secrets, debug code, and unintended API or behavior changes.
2. Run the narrowest owning test suite through the repository's normal command, including a regression test for the changed behavior. If tests touch external systems, use the project's approved fixture or test environment.
3. Run the owning package's typecheck or build and required lint/format checks. For cross-package changes, run the repository's aggregate check. Use the owning package as test working directory when the repository requires it.
4. If a check fails, diagnose and fix it, then rerun the failed check and any checks affected by that fix. Do not claim success from a command truncated by a timeout, a pipe that hid the failing exit status, or a check run before the last edit.
5. Report the commands that ran, the result, and anything not checked. Distinguish an unverified integration from one actually exercised. Finish only when the changed tree is consistent, or state the concrete blocker.

For Anvil Code's TypeScript packages: run `bun typecheck` in each affected package, `bun test <focused files>` from the package that owns them, and `bun run check` from the monorepo root. Never run tests from the monorepo root. For desktop Rust changes, follow `packages/desktop/AGENTS.md` instead of applying the TypeScript recipe.
