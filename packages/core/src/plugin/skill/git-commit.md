# Git Commit & Worktree Flow

Use when the user explicitly asks for a commit or branch/worktree isolation. An uncommitted code request is not permission to commit, push, or discard work.

1. Inspect `git status --short`, current branch, diff, and any staged changes. Identify pre-existing work before touching the index. Never assume every modified file belongs to this task.
2. For a new isolated task, create a named worktree from the intended branch through the available worktree tool or `git worktree add` if no dedicated tool exists. Verify its directory and branch, then run subsequent commands there. Do not remove a worktree with uncommitted changes unless the user explicitly authorizes discarding them.
3. If committing, group changes by coherent behavior. Stage explicit file paths with `git add -- <paths>`; inspect `git diff --cached --check`, `git diff --cached --stat`, and the staged patch. Keep unrelated files and secrets out. If the staging area already contains user work, preserve it and avoid silently including it in your commit.
4. Run the checks relevant to the staged change. Make a conventional commit (`feat(scope): ...`, `fix(scope): ...`, `test(scope): ...`) whose subject describes the result, not the process. Verify the resulting commit and remaining worktree status.
5. Report the commit hash and any remaining uncommitted changes. Push or rewrite history only on explicit request; do not clean up branches or worktrees that still hold user work.
