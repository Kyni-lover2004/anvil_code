# Code Review

Inspect the full diff (`git diff`) and changed callers. Report concrete bugs only, ordered by severity:
1. **Correctness & edge cases:** off-by-one, empty/null inputs, error propagation, skipped cleanup.
2. **Trust boundaries & security:** injection, path traversal, leaked secrets/tokens, unvalidated external input.
3. **Concurrency & state:** races, stale locks/caches, orphaned background tasks/processes.
4. **Contracts & bloat:** broken callers/schemas, duplicated logic, unused code. State file:line and concrete trigger.
