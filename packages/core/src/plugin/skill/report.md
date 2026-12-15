# Report an Anvil Code Issue

Turn the user's bug into a concise, reproducible GitHub issue.

## Workflow

1. Verify it is not documented behavior (<https://opencode.ai/docs/>).
2. Search duplicates: `gh issue list --repo anomalyco/opencode --state all --search "<keywords>"` (or target fork repo).
3. Collect missing diagnostics below; skip commands for values already in Runtime Diagnostics Snapshot unless user says they differ. Mark failed probes `Unavailable: <reason>`.
4. Logs: extract at most ~40 relevant lines around the failure (`opencode.log` / `opencode-<channel>.log`), never the full file.
5. Redact all API keys, tokens, auth headers, private URLs, usernames in paths, prompts, and confidential files.
6. Draft with the template below, confirm title/body with user, then publish: `gh issue create --title "<area>: <symptom>" --body-file <tmp.md> [--repo owner/name]`.

## Template

```markdown
## Summary
<!-- 1-2 sentences on bug & impact -->

## Environment
- Anvil Code version: <!-- or Unavailable -->
- Client: <!-- Desktop, TUI, CLI, Web, serve -->
- Model / provider: <!-- or Not relevant -->
- OS / Terminal / Shell / Channel: <!-- values -->
- Active plugins: <!-- list or none -->

## Reproduction
1. <!-- step -->

## Expected vs Actual Behavior
<!-- Expected ... / Actual + exact error -->

## Additional Context
<!-- <=40 lines of log, config snippet, frequency -->
```
