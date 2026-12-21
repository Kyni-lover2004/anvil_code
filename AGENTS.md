# Repository Instructions

Concise, high-signal guide for working in **Anvil Code** (`packages/desktop` native Rust/Rune client + OpenCode TS/Bun monorepo).

- **Service & sidecar changes:** read [`SERVICE_GUIDE.md`](SERVICE_GUIDE.md) first (`OPENCODE_CHANNEL=anvil`, `service-anvil.json`, isolated `anvil-code/opencode.db` with a one-time history import, `ANVIL_DEFAULTS`, and deployment pitfalls).

## 1. Desktop Workspace (`packages/desktop`)

- `packages/desktop` is a self-contained Cargo workspace. Always run `cargo` and scripts with `cwd` inside `packages/desktop` (never `--manifest-path packages/desktop/Cargo.toml`).
- Read `packages/desktop/AGENTS.md` before modifying Rust UI/desktop crates.
- Keep files `<= 800` lines (`bash scripts/guardrails.sh` must pass `14/14` before committing).
- **Build & verify**:
  - Fast dev binary: `OPENCODE_RUNE_BUNDLE_I18N=1 GHOSTTY_VT_LIB="/Users/egor/.cache/seer/ghostty-vt/ghostty-83fb95624b04-aarch64-apple-darwin-releasefast/libghostty-vt.a" cargo build --offline --profile dev-fast -p opencode-desktop --no-default-features --features "knobs,office"`
  - Visual UI checks: capture rendered frames via `--snap` (`--scene`, `--script`, `--at`, `ANVIL_SPLASH_PREVIEW=1` for startup splash) and inspect the PNGs.
  - Packaged macOS release: `bash apps/desktop/scripts/package-anvil.sh` (`release-thin`, `stable`, `com.anvilcode.desktop`).
- **Key Anvil Invariants**:
  - `splash.rs` and `sidebar/meadow/` (`state.rs`, `art.rs`, `mod.rs`): drive animations via `*s.clock`, inspect session transcripts in `O(1)` (`Tracked::untracked` / `Paused`), and snap pixel geometry to integer grid coordinates.
  - Host OS automation (`plugin_host/native/computer_use.rs`): keep gated to local sessions (`is_host_control_tool`) and execute blocking OS calls asynchronously via `rune::task::spawn`.
  - Web bundle for CLI builds: compile Rune web UI first (`cd packages/desktop && pwsh scripts/web.ps1 -NoServe`) or pass `--skip-web-ui` to `packages/cli` headless builds.

## 2. TypeScript / Core Monorepo (`packages/*`)

- **Dependency direction**: `schema -> core, protocol -> server`; `client` depends only on `schema` and `protocol`; `sdk` composes all three.
- **Codegen & sync**: After Protocol or Server `HttpApi` changes, run `bun run generate` in `packages/client` (never edit generated files). Keep `packages/ai` and `packages/ai-rs` in sync.
- **Session & plugins**: Keep durable session history irreducible (`Session.prompt` -> `session.inbox.enqueued` -> `session.inbox.delivered`; one `llm.stream` per step). Server handlers never block on lazy plugin activation (`Plugin.awaitActivation`).
- **Style**: Validate once at boundaries; prefer `const`, early returns (no `else`), `Bun.file()`, functional array methods, and direct named imports (no `*`, no import aliases, no `any`, no defensive re-validation or redundant `try/catch`). Keep helpers cohesive and comment only the non-obvious *why*.
- **Checks & tests**:
  - Root check: `bun run check` (`lint` + `typecheck`), plus `bun run lint:changed` when editing `packages/ui`. Local `bun typecheck` runs per-package; `typecheck:tsc` is authoritative on discrepancies.
  - Run tests only inside the owning package (`cd packages/core && bun test ...`), avoiding `globalThis` mocks.

## 3. Git Workflow

- Commits: conventional `type(single-scope): summary` (`feat`, `fix`, `docs`, `chore`, `refactor`, `test`).
- Default remote branch: push to `github HEAD:main` (`.husky/pre-push` runs `bun run lint:changed --committed && bun run check`).
