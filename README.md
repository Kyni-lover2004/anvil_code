<div align="center">

<br />

<img src="packages/desktop/apps/desktop/assets/icon-prod/art-512.png" alt="Anvil Code" width="88" height="88" />

<h1>Anvil Code</h1>

<p>
  <strong>Nocturnal Rust &amp; Metal workspace for AI coding agents.</strong><br />
  Alow-inspired visual craft built natively on top of OpenCode.
</p>

<p>
  <code>Rust + Metal (Rune)</code> &nbsp;·&nbsp; <code>macOS Apple Silicon</code> &nbsp;·&nbsp; <code>60 fps UI</code> &nbsp;·&nbsp; <code>Native Computer Use</code>
</p>

<br />

</div>

---

## Overview

**Anvil Code** combines OpenCode's provider-agnostic agent backend with a custom nocturnal interface inspired by [Alow](https://alow.me/): flat `#141414` / `#171717` graphite surfaces, crisp pixel-art craft, real-time session context analytics, native macOS desktop &amp; browser automation, and a context-linked pixel mascot that forges beside an anvil as your agent writes code.

<br />

## Aesthetic &amp; Interface

- **Nocturnal Alow Palette** — Deep obsidian surfaces (`#141414` canvas, `#171717` panels, `#1c1c1c` capsules), vertical project-grouped sidebar with rose-pink (`#d4829c`) folder leads, and a one-time `"anvil.visuals"` settings migration ([`themes.rs`](packages/desktop/crates/opencode-ui/src/themes.rs), [`stored.rs`](packages/desktop/features/settings/src/stored.rs)).
- **Capsule Header &amp; Tick Rail** — Compact `[ Overview | Changes | Preview | Terminal ]` capsule header ([`header.rs`](packages/desktop/apps/desktop/src/shell/view/header.rs)) paired with a right-edge prompt jump rail ([`tick_rail.rs`](packages/desktop/apps/desktop/src/shell/view/session/tick_rail.rs)).
- **Project Landing Dashboard** — Radial dot-matrix backdrop with project header, recent tasks, instructions, and workspace folders ([`landing.rs`](packages/desktop/apps/desktop/src/shell/view/home/landing.rs)).
- **Task Overview Panel** — Live turn status, git branch/worktree context, turn-by-turn dot-matrix token usage graph, one-click `Compact session`, and changed files summary ([`overview.rs`](packages/desktop/apps/desktop/src/shell/view/overview.rs)).

<br />

## Context-Linked Pixel Meadow &amp; Anvil Mascot

Instead of idle timers or random loops, the bottom-left pixel meadow is deterministically bound to what the active session is doing right now ([`sidebar/meadow/`](packages/desktop/apps/desktop/src/shell/view/sidebar/meadow/mod.rs)):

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
│   ├── shell/view/sidebar/meadow/
│   │   ├── state.rs   ── O(1) tail inspection via Tracked::untracked & Paused
│   │   ├── art.rs     ── Pure Shape vector/pixel primitives & forge props
│   │   └── mod.rs     ── RetainedRegion partial redraws (33 ms active / 90 ms idle)
│   ├── shell/view/{home/landing.rs, overview.rs, header.rs, session/tick_rail.rs}
│   └── plugin_host/native/computer_use.rs ── Async off-UI macOS automation
├── Built-in Client MCP & Browser Plugins
│   ├── features/workspace-tools/rune_mcp  ── Local-only host tool gating
│   └── plugins/browser/{init.js,mcp.js}   ── Precompiled .psbc browser actions
└── Sidecar Runtime
    └── sidecar/cli.rs ── Prioritizes bundled/official v2 CLI over legacy PATH binaries
```

### Key Architectural Changes &amp; Performance Work

1. **Modular Meadow Pipeline &amp; Zero-Leak Reactivity**
   - Split the sidebar mascot into `state.rs` (activity classifier + state machine), `art.rs` (pixel sprites &amp; forge props), and `mod.rs` (`RetainedRegion` lifecycle), keeping every source file cleanly beneath the repository's 800-line ceiling (`14/14` guardrails passing).
   - Reads live session transcripts via `Tracked::untracked` and `rune::tracked::Paused`, scanning only the tail `1–2` messages in `O(1)` without triggering full-window relayouts on token deltas.
   - Crisp whole-pixel sprite snapping and Retina-aligned shapes eliminate sub-pixel shimmer during walks, hops, and breeze sways.

2. **Off-UI Native macOS Computer Use (`computer_*`)**
   - Implemented [`computer_use.rs`](packages/desktop/apps/desktop/src/plugin_host/native/computer_use.rs) directly on the host MCP bridge (`rune_mcp`), isolated strictly to local machine sessions (`is_host_control_tool`).
   - All screen captures (`screencapture` + `sips` resize capped at `1440 px` JPEG with exact logical coordinate mapping for Retina displays), window enumeration (`CGWindowListCopyWindowInfo`), and CoreGraphics input (`CGEvent` / clipboard-preserved Unicode typing) execute asynchronously on background worker threads (`rune::task::spawn`) so frame pacing stays unaffected.

3. **Full Browser Automation Fallback (`browser_*`)**
   - Extended [`plugins/browser/mcp.js`](packages/desktop/plugins/browser/mcp.js) and [`init.js`](packages/desktop/plugins/browser/init.js) with `browser_click`, `browser_fill`, `browser_press`, `browser_scroll`, and `browser_wait` mapped directly to `@eN` accessibility refs, plus expanded interactive roles and state extraction (`value`, `checked`, `disabled`).

4. **Stable Release Packaging &amp; Sidecar Resolution**
   - Added [`package-anvil.sh`](packages/desktop/apps/desktop/scripts/package-anvil.sh) compiling with `--profile release-thin` (`lto = "thin"`, `codegen-units = 16`), `OPENCODE_RUNE_BUILD_CHANNEL=stable` (activating both built-in browser and Office engine feeds), and full macOS TCC privacy descriptions in `Info.plist`.
   - Updated [`sidecar/cli.rs`](packages/desktop/apps/desktop/src/workspace/servers/sidecar/cli.rs) to resolve modern `opencode-cli` (`v2.4.6`+) before stale Homebrew `PATH` binaries (`1.x`).
   - Verified headless Metal `--snap` benchmarks of the packaged `release-thin` binary (`1280×800`, 60 fps): **`0.97–1.47 ms` mean CPU frame time**, **`0` frames over the `16.67 ms` budget**.

<br />

## Build &amp; Run (macOS Apple Silicon)

```zsh
# Build optimized release bundle, generate Info.plist, and ad-hoc sign Anvil Code.app
bash packages/desktop/apps/desktop/scripts/package-anvil.sh

# Launch (terminates any stale instance first)
killall opencode-desktop 2>/dev/null; open "Anvil Code.app"
```

### macOS Permissions for Computer Use

For full desktop automation (`computer_screenshot`, `computer_click`, `computer_type`, `computer_key`, `computer_scroll`), grant **Anvil Code** access in **System Settings → Privacy &amp; Security**:

- **Screen &amp; System Audio Recording** — captures screens and window bounds.
- **Accessibility** — posts CoreGraphics mouse, scroll, and keyboard events.

---

<p align="center">
  Built on top of <a href="https://github.com/anomalyco/opencode">OpenCode</a> — independent custom desktop fork, not built by or affiliated with the OpenCode team.
</p>
