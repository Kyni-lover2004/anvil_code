<div align="center">

<br />

<img src="packages/desktop/apps/desktop/assets/icon-prod/art-512.png" alt="Anvil Code" width="88" height="88" />

<h1>Anvil Code</h1>

<p>
  <strong>Nocturnal Rust &amp; Metal workspace for AI coding agents.</strong><br />
  Alow-inspired visual craft built natively on top of OpenCode.
</p>

<p>
  <code>Rust + Metal / DirectX (Rune)</code> &nbsp;·&nbsp; <code>macOS &amp; Windows</code> &nbsp;·&nbsp; <code>60 fps UI</code> &nbsp;·&nbsp; <code>Native Automation</code>
</p>

<p>
  <strong>English</strong> &nbsp;·&nbsp; <a href="README.ru.md">Русский</a>
</p>

<br />

</div>

---

## Overview

**Anvil Code** pairs OpenCode's provider-agnostic agent runtime with a custom nocturnal desktop interface inspired by [Alow](https://alow.me/): flat `#141414` / `#171717` graphite surfaces, crisp pixel-art animations, an organized model &amp; thinking effort picker, real-time session context analytics, and native macOS desktop &amp; browser automation.

<br />

## Aesthetic &amp; Interface

- **Startup Forge Splash** — Every launch opens cleanly in `#141414` with a centered pixel-art anvil, glowing `< />` code billet, and animated blacksmith hammer strikes with golden forge sparks before cross-fading into your workspace ([`splash.rs`](packages/desktop/apps/desktop/src/shell/view/splash.rs)).
- **Nocturnal Alow Palette** — Deep obsidian surfaces (`#141414` canvas, `#171717` panels, `#1c1c1c` capsules), vertical project-grouped sidebar with rose-pink (`#d4829c`) folder leads, and a one-time `"anvil.visuals"` theme setup ([`themes.rs`](packages/desktop/crates/opencode-ui/src/themes.rs), [`stored.rs`](packages/desktop/features/settings/src/stored.rs)).
- **Organized Model Picker** — Compact provider filter strip (`All`, connected providers with brand icons &amp; counts, emerald `Free` tag filter), clean section dividers, model family icons, and right-aligned source badges instead of cramped inline provider strings ([`dialog.rs`](packages/desktop/crates/session-view/src/pickers/dialog.rs), [`models.rs`](packages/desktop/crates/session-view/src/pickers/host/models.rs)).
- **Tiered Thinking Effort Scale** — Stepped signal-bar indicators and refined nocturnal accent tints across `Default`, `Low`, `Medium`, `High`, and `XHigh` in the composer pill, dropdown menu, and hover flyout ([`effort_style.rs`](packages/desktop/crates/session-view/src/pickers/effort_style.rs), [`view.rs`](packages/desktop/crates/session-view/src/pickers/view.rs), [`flyout.rs`](packages/desktop/crates/session-view/src/pickers/flyout.rs)).
- **Capsule Header, Landing &amp; Task Overview** — Compact `[ Overview | Changes | Preview | Terminal ]` capsule header ([`header.rs`](packages/desktop/apps/desktop/src/shell/view/header.rs)), right-edge prompt jump rail ([`tick_rail.rs`](packages/desktop/apps/desktop/src/shell/view/session/tick_rail.rs)), radial dot-matrix project landing ([`landing.rs`](packages/desktop/apps/desktop/src/shell/view/home/landing.rs)), and turn-by-turn token context drawer ([`overview.rs`](packages/desktop/apps/desktop/src/shell/view/overview.rs)).

<br />

## Context-Linked Pixel Meadow &amp; Anvil Mascot

Instead of random idle timers, the bottom-left pixel meadow is deterministically bound to live session activity ([`sidebar/meadow/`](packages/desktop/apps/desktop/src/shell/view/sidebar/meadow/mod.rs)):

| Live Session State | Source Signal | Mascot &amp; Scene Behaviour |
| :--- | :--- | :--- |
| **Editing / Building** | `edit`, `write`, `patch`, `codemode` | **Forge (`forge`)** — Clawd swings a hammer over a pixel anvil with glowing hot metal &amp; flying orange-gold sparks |
| **Terminal Commands** | `shell`, `bash`, `!` note | **Shell (`shell`)** — sits beside a blinking green `>_` terminal screen |
| **Reading Files** | `read`, `list`, `view`, `open_file` | **Read (`read`)** — holds a pixel page/folder and scans left-right |
| **Search / Browser / UI** | `grep`, `glob`, `websearch`, `browser_*`, `computer_*` | **Scan (`scan`)** — patrols the meadow with a pixel magnifying glass |
| **Reasoning** | Open `Part::Reasoning` | **Think (`think`)** — looks upward beneath animated thought bubbles |
| **Subagents** | `running_subagents` / `subagent` | **Direct (`agents`)** — commands `1–3` mini helper Clawds running across the grass |
| **Compacting** | `Message::Compaction` | **Compact (`compact`)** — rhythmic `> <` squeeze motion |
| **Permission / Question** | Active `Pending::Permission` / `Form` | **Wait (`?`)** — `#ece2a8` pixel `?` pulsing smoothly overhead |
| **Composing** | Non-empty prompt editor | **Peek** — watches quietly from the left edge of the grass |
| **Turn Finished** | Clean completion vs. `has_error` / stop | **Done / Error** — waves a checkered finish flag (`^ ^`) or shakes (`x x` + `!`) |

<br />

## Architecture &amp; Optimizations

```
Anvil Code.app (macOS Bundle, com.anvilcode.desktop)
├── Native UI Shell (Rust + Metal / Rune)
│   ├── shell/view/splash.rs               ── Pixel anvil-forging startup animation & smooth fade
│   ├── shell/view/sidebar/meadow/
│   │   ├── state.rs                       ── O(1) tail inspection via Tracked::untracked & Paused
│   │   ├── art.rs                         ── Pure Shape pixel sprites & forge props
│   │   └── mod.rs                         ── RetainedRegion partial redraws (33 ms active / 90 ms idle)
│   ├── crates/session-view/src/pickers/
│   │   ├── dialog.rs & effort_style.rs    ── Provider filter bar, clean badges & thinking tiers
│   │   └── host/models.rs                 ── Cached & Free-aware model filtering
│   ├── shell/view/{home/landing.rs, overview.rs, header.rs, session/tick_rail.rs}
│   └── plugin_host/native/computer_use.rs ── Async off-UI macOS automation
├── Built-in Client MCP & Browser Plugins
│   ├── features/workspace-tools/rune_mcp  ── Local-only host tool gating
│   └── plugins/browser/{init.js,mcp.js}   ── Precompiled .psbc browser actions
    └── sidecar/
        ├── mod.rs & shell_env.rs           ── Isolated service-anvil.json & shared opencode.db
        └── cli.rs                          ── Bundles opencode-cli v2.5.1-anvil.1 (channel=anvil)
```

### Key Technical Changes

1. **Modular UI &amp; Zero-Leak Reactivity**
   - The meadow mascot (`state.rs` / `art.rs` / `mod.rs`) scans only the tail `1–2` transcript messages in `O(1)` via `Tracked::untracked` and `rune::tracked::Paused`, avoiding full-window relayouts on token deltas while honoring the 800-line per-file guardrail.
   - `splash.rs` drives deterministic 60 fps pixel frames off the kernel simulation clock (`*s.clock`) and hands focus cleanly back to the workspace once ready.

2. **Off-UI Native macOS Computer Use (`computer_*`)**
   - [`computer_use.rs`](packages/desktop/apps/desktop/src/plugin_host/native/computer_use.rs) exposes `computer_screenshot`, `computer_windows`, `computer_click`, `computer_type`, `computer_key`, `computer_scroll`, and `computer_open_app` for local sessions (`is_host_control_tool`).
   - Captures (`screencapture` + `sips` resize), window lookup (`CGWindowListCopyWindowInfo`), and CoreGraphics events run asynchronously via `rune::task::spawn` off the UI thread.

3. **Expanded Browser Automation (`tools.browser.*`)**
   - Built-in desktop browser engine with [`plugin-browser`](packages/plugin-browser/src/skill.ts) supporting `tabs`, `snapshot`, `click`, `fill`, `evaluate`, `wait`, `screenshot`, `console`, `network`, and performance/heap inspection.

4. **Standalone Isolated Server, Baked-in Capabilities & Token-Trimmed Skills**
   - [`package-anvil.sh`](packages/desktop/apps/desktop/scripts/package-anvil.sh) builds `--profile release-thin` (`OPENCODE_RUNE_BUILD_CHANNEL=stable`, `com.anvilcode.desktop`) alongside a dedicated `opencode-cli` (`OPENCODE_CHANNEL=anvil`, `2.5.1-anvil.1`) inside `Contents/Resources/` with TCC descriptions in `Info.plist` and ad-hoc code signing.
   - Isolated service discovery (`service-anvil.json` in [`service-config.ts`](packages/cli/src/services/service-config.ts) & [`sidecar/mod.rs`](packages/desktop/apps/desktop/src/workspace/servers/sidecar/mod.rs)) prevents port/server conflicts with OpenCode while preserving shared projects, sessions, and providers (`opencode.db` + `~/.config/opencode/opencode.json`).
   - Built-in agent defaults (`ANVIL_DEFAULTS` in [`resolve.ts`](packages/core/src/flag/resolve.ts)): `todo`, `home_memory`, `full_codemode` (+ agents/repl/wait), `sqlite_fts`, `session_tools`, `compaction_jobs`, `sidebar_multi_select`, `mcp_apps`.
   - Expanded core tools: LSP runtime & `diagnostics` ([`lsp.ts`](packages/core/src/lsp.ts), [`diagnostics.ts`](packages/core/src/tool/plugin/diagnostics.ts)), atomic `multi_edit` ([`multi-edit.ts`](packages/core/src/tool/plugin/multi-edit.ts)), PDF `pages` slicing ([`pdf-pages.ts`](packages/core/src/tool/pdf-pages.ts)), `grep` context/output modes ([`grep.ts`](packages/core/src/tool/plugin/grep.ts)), `websearch` domain filters ([`websearch.ts`](packages/core/src/websearch.ts)), `subagent` git worktree isolation ([`subagent.ts`](packages/core/src/tool/plugin/subagent.ts)), and cross-harness [`tool-input-repair.ts`](packages/core/src/plugin/tool-input-repair.ts).
   - 7 compact built-in engineering skills (`systematic-debugging`, `verification-before-done`, `code-review`, `git-commit`, `web-research`, `frontend-ui-check`, `safe-refactor`) + trimmed built-in prompts in [`skill.ts`](packages/core/src/plugin/skill.ts).
   - Verified headless Metal `--snap` benchmarks of the packaged `release-thin` binary (`1280×800`, 60 fps): **`2.0–2.3 ms` mean CPU frame time**, **`0` frames over the `16.67 ms` budget**.

<br />

## Build &amp; Run

### Windows (One-Click Installer)

1. Download **`Anvil-Code-2.5.1-windows-x64-setup.exe`** from [GitHub Releases](https://github.com/Kyni-lover2004/anvil_code/releases) (built automatically by [`.github/workflows/build-windows.yml`](.github/workflows/build-windows.yml)).
2. Double-click the setup — installs per-user under `%LOCALAPPDATA%\Anvil Code` with no administrator rights required, creates Start Menu &amp; Desktop shortcuts, and bundles the isolated `opencode-cli.exe` server (`service-anvil.json`) without conflicting with OpenCode.
3. Or build locally on Windows with PowerShell:

```powershell
pwsh packages/desktop/apps/desktop/scripts/package-anvil.ps1 -Out dist-win -Arch x64
```

### macOS Apple Silicon

```zsh
# Build optimized release bundle, generate Info.plist, and ad-hoc sign Anvil Code.app
bash packages/desktop/apps/desktop/scripts/package-anvil.sh

# Launch (terminates any stale instance first)
killall opencode-desktop 2>/dev/null; open "../Anvil Code.app"
```

### macOS Permissions for Computer Use

For desktop automation (`computer_*`), grant **Anvil Code** access in **System Settings → Privacy &amp; Security**:

- **Screen &amp; System Audio Recording** — captures screens and window bounds.
- **Accessibility** — posts CoreGraphics mouse, scroll, and keyboard events.

---

<p align="center">
  Built on top of <a href="https://github.com/anomalyco/opencode">OpenCode</a> — independent custom desktop fork, not built by or affiliated with the OpenCode team.
</p>
