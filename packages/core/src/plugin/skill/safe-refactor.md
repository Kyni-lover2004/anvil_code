# Safe Refactor

1. Trace all callers, exports, schemas, and tests with `grep` before editing; inspect invariants.
2. Keep refactors local and incremental — extract shared helpers cleanly, preserve public behavior unless changing it by design.
3. Prefer `multi_edit` for coordinated multi-hunk edits in one file so nothing saves half-applied.
4. Run `diagnostics`, affected tests, and `typecheck` across all downstream packages.
