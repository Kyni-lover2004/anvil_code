# Verification Before Done

Never claim success from memory or stale output — verify after the final edit:
1. Run the narrowest owning test suite + any new regression test (`bun test <files>` from package dir, or `cargo test`).
2. Run package `typecheck` / build and lint (`oxlint`, `guardrails.sh` for desktop). Check `diagnostics` if LSP is configured.
3. Inspect `git status` and `git diff` for leftover debug code, unintended files, or type suppressions.
4. Report exact commands run, observed pass/fail counts, and anything skipped or unverified.
