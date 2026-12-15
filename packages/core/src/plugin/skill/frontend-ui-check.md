# Frontend UI Check

Load the `browser` skill first, then verify live UI changes in Anvil Code's browser:
1. Open URL/file with `tabs.open`, wait for settle (`wait`), check `console({ level: "error" })` and failed `network.list` entries.
2. Inspect layout/controls via `snapshot({ interactive: true })`, test interactions (`click`, `fill`), and confirm updated state with a fresh `snapshot`.
3. Capture `screenshot` (and `--snap` for desktop Rust UI) to inspect visual regressions before finishing.
4. Remember `localhost` runs on the server host; close temporary tabs when done.
