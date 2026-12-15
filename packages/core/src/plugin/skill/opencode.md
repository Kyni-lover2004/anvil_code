# Anvil Code

Index of Anvil Code (OpenCode V2 engine) concepts. Fetch <https://opencode.ai/docs/> or <https://opencode.ai/docs/llms.txt> as source of truth before answering or editing config. Answer for V2; check <https://opencode.ai/v1/docs/> only for V1 questions or migrations, and never emit deprecated fields.

## [CLI](https://opencode.ai/docs/cli)

Terminal/TUI settings (`run`, `mini`, `themes`, `keybinds`, `diffs`) live only in global `~/.config/opencode/cli.json` (never in `opencode.json`). `OPENCODE_CLI_CONFIG_CONTENT` overrides inline.

- [CLI settings](https://opencode.ai/docs/cli/config) · [Keybinds](https://opencode.ai/docs/cli/keybinds) (never guess IDs or defaults).

## [Configuration](https://opencode.ai/docs/config)

JSON/JSONC with `"$schema": "https://opencode.ai/config.json"`. Precedence root -> Location directory: direct `opencode.json(c)` first, then `.opencode/opencode.json(c)`. Preserve unrelated keys. Changes hot-reload; no restart needed (`/reload` if forced).
Common keys: `model`, `default_agent`, `permissions`, `agents`, `commands`, `plugins`, `providers`, `mcp`, `skills`, `instructions`, `references`, `formatter`, `lsp`.

## [MCP servers](https://opencode.ai/docs/mcp-servers)

Prefer CLI to preserve config: `opencode mcp add <name> --global --url <url>` / `opencode mcp list`. OAuth is default for remote servers (never run `opencode mcp auth` in shell; tell user to sign in via `/mcps`). Use `{env:VAR}` instead of inline secrets.

## [V1 to V2 migration](https://opencode.ai/docs/migrate-v1) & [Plugins](https://opencode.ai/docs/build/plugins)

V1 configs work; server & plugin APIs changed. Inspect full config before migrating; see [plugins](https://opencode.ai/docs/build/plugins), [CLI plugins](https://opencode.ai/docs/build/plugins/cli), [RPC](https://opencode.ai/docs/build/plugins/rpc).

## [Service](https://opencode.ai/docs/troubleshooting#check-the-background-service)

Shared background service owns sessions/tools (`opencode service status` / `restart` only if unhealthy).

## [API](https://opencode.ai/docs/build/api)

OpenAPI spec: `/openapi.json` (<https://opencode.ai/docs/openapi.json>). Prefer built-in tools (`tools.opencode.*` via `search(...)`), fallback `opencode api <method> <path> [--data JSON]`.

## [Client](https://opencode.ai/docs/build/client) & [SDK](https://opencode.ai/docs/build/sdk)

- `@opencode/client` (Promise/async-iterable) & `@opencode/client/effect` (typed Effects/Streams/`Service`).
- In-process embedding: [Effect SDK](https://opencode.ai/docs/build/sdk/effect), [Cloudflare DO SDK](https://opencode.ai/docs/build/sdk/cloudflare).

## [Troubleshooting](https://opencode.ai/docs/troubleshooting)

- Check `opencode service status` and `opencode api get /api/info`; isolate with `opencode --standalone`.
- Inspect log (`OPENCODE_LOG_LEVEL=DEBUG` to reproduce): `role=cli` (startup) vs `role=server` (sessions/tools/plugins).
- Never delete DB or service files while diagnosing; redact keys/tokens/prompts before sharing.
