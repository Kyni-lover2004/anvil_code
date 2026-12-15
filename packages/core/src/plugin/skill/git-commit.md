# Git Commit & Worktree Flow

1. Inspect `git status` and `git diff` — never stage `.env`, keys, credentials, or build junk.
2. Stage exact files (`git add <paths>`) in one logical unit; keep unrelated changes separate.
3. Check `git diff --cached` and commit with Conventional Commits (`<type>(scope): imperative summary <=72 chars`). Never use `--no-verify` unless asked; on hook failure, fix and create a new commit.
4. For parallel or risky tasks, spawn `subagent` with `isolation: "worktree"` so each task stays isolated.
