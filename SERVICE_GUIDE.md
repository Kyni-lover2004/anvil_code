# Service & Sidecar Agent Guide (Anvil Code)

Руководство для агентов, дорабатывающих серверную часть (`packages/core`, `packages/cli`, `packages/server`) и её интеграцию с нативным клиентом (`packages/desktop`). Содержит инварианты, нарушение которых уже приводило к потере проектов/моделей, конфликту портов с OpenCode и падению расширений.

---

## 1. Изоляция сервиса и совместимость с установленным OpenCode

Anvil Code и обычный OpenCode могут работать на одной машине одновременно. Их разделение строится на трёх связках:

1. **Канал сборки `OPENCODE_CHANNEL=anvil`**
   - Скрипты упаковки ([`package-anvil.sh`](packages/desktop/apps/desktop/scripts/package-anvil.sh), [`package-anvil.ps1`](packages/desktop/apps/desktop/scripts/package-anvil.ps1)) собирают встроенный `opencode-cli` с `OPENCODE_CHANNEL=anvil`.
   - В [`packages/cli/src/services/service-config.ts`](packages/cli/src/services/service-config.ts) это даёт отдельный файл регистрации **`service-anvil.json`** (вместо `service.json`) и отдельный порт по хешу канала (вместо `0xc0de` / `49374`; на Windows порты `>= 0x8000` дополнительно переносятся в диапазон `0x7000`).
2. **Идентификатор бандла, профили десктопа и локальный поиск сервера**
   - В [`packages/desktop/apps/desktop/src/workspace/servers/sidecar/mod.rs`](packages/desktop/apps/desktop/src/workspace/servers/sidecar/mod.rs) выбор `service-anvil.json` завязан на `option_env!("OPENCODE_RUNE_BUNDLE_ID") == Some("com.anvilcode.desktop")`.
   - На старте [`apps/desktop/src/lib.rs`](packages/desktop/apps/desktop/src/lib.rs) дополнительно переводит [`opencode-kit/src/local_service.rs`](packages/desktop/crates/opencode-kit/src/local_service.rs) на `service-anvil.json` и отключает fallback на `:4096`, а [`dirs.rs`](packages/desktop/apps/desktop/src/workspace/system/dirs.rs) / [`install.rs`](packages/desktop/apps/desktop/src/workspace/system/install.rs) изолируют профиль десктопа в `anvil-code.stable` (чтобы Anvil Code и OpenCode работали одновременно без конфликта `opencode.sqlite`, staged `cli/` и версии сервера).
   - **Не меняйте** `OPENCODE_RUNE_BUNDLE_ID=com.anvilcode.desktop` и `OPENCODE_CHANNEL=anvil` порознь — при рассинхронизации десктоп попытается подключиться к `service.json` чужого процесса и упадёт с конфликтом или предупреждением о перезапуске сервера.
3. **Фоновый демон переживает закрытие окна**
   - Процесс `opencode-cli serve --service` может оставаться в памяти после `Cmd + Q` / закрытия GUI.
   - Если вы пересобрали сервер (`packages/core` / `packages/cli`), проверяйте, что запущенный сервис обновил версию (`Contents/Resources/opencode-cli --version`), иначе десктоп продолжит общаться со старым демоном.

---

## 2. База данных, папки и модели пользователей

Чтобы обновления не «обнуляли» список проектов, сессий, провайдеров и моделей:

1. **Общая база `opencode.db`**
   - [`packages/cli/src/database-path.ts`](packages/cli/src/database-path.ts) включает канал `"anvil"` в список использующих `opencode.db`.
   - [`packages/desktop/apps/desktop/src/workspace/servers/sidecar/shell_env.rs`](packages/desktop/apps/desktop/src/workspace/servers/sidecar/shell_env.rs) при `OPENCODE_RUNE_BUNDLE_ID == "com.anvilcode.desktop"` дополнительно задаёт `OPENCODE_DISABLE_CHANNEL_DB=1`.
   - **Не переключайте** Anvil Code на отдельную канальную БД (`opencode-anvil.db`) и не меняйте имя `opencode.db` / каталог `~/.local/share/opencode` (иначе у пользователя пропадут все папки, история и модели).
2. **Ограничения SQLite для macOS**
   - На macOS `bun:sqlite` использует системную `libsqlite3.dylib`, а не встроенную в Bun ([`packages/core/AGENTS.md`](packages/core/AGENTS.md)).
   - Запрещены конструкции новее SQLite 3.39.4 (без `->`, `->>`, `unixepoch()`, `concat()`, `string_agg()`, `jsonb_*`). Локальные тесты на свежих ОС этого не поймают, но старые macOS упадут.
3. **Изоляция тестов и ручных прогонов**
   - Никогда не гоняйте экспериментальный сервер поверх реальных `~/.local/share/opencode` или `service-anvil.json`.
   - Передавайте изолированные `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` (и `RUNE_DIRS_ROOT` для десктопа), а после проверки удаляйте временные каталоги.

---

## 3. Флаги возможностей (`ANVIL_DEFAULTS`) и кеш сессий

- **Где включать фичи:** в [`packages/core/src/flag/resolve.ts`](packages/core/src/flag/resolve.ts) есть `ANVIL_DEFAULTS` (сейчас там `todo`, `home_memory`, `full_codemode`, `codemode_agents`, `codemode_repl`, `codemode_wait`, `codemode_shell_timeout`, `sqlite_fts`, `session_tools`, `compaction_jobs`, `sidebar_multi_select`, `mcp_apps`). Они автоматически активны при `channel === "anvil"`.
- Новые стабильные возможности добавляйте через `ANVIL_DEFAULTS`, не вынося сырые отладочные тумблеры в UI настроек. Учитывайте: флаги из `ConfigFlag.localOnly` всё равно отключаются вне `local`/`dev`.
- **Почему в старых чатах не видны правки промптов и скиллов:** в `opencode.db` таблица `instruction_state` фиксирует baseline инструкций и список скиллов на момент старта сессии. После правки промптов/тулов/скиллов обязательно проверяйте результат в **новой сессии** (а не в старом треде).

---

## 4. Инструменты, MCP, API и плагины

1. **Core-инструменты (`packages/core/src/tool/`)**
   - Перед правкой обязательно прочтите [`packages/core/src/tool/AGENTS.md`](packages/core/src/tool/AGENTS.md).
   - Права запрашиваются через `Permission.invocation(context)`. Не используйте `catchCause` и не перехватывайте пользовательские отказы/исправления (`Permission.BlockedError`, `Permission.CorrectedError`) внутри leaf-исполнителя — они пробрасываются на границу `SessionModelRequest.executeTool`.
   - Помните про **Code Mode**: инструменты с `codemode !== false` попадают внутрь JS-песочницы `execute` (`tools.*`), а не в прямой tool-list модели (`tool/model-policy.ts`, `tool/runtime.ts`).
2. **Схема HTTP API и клиенты**
   - При изменении `packages/protocol` или `packages/server` запускайте кодогенерацию клиента (`cd packages/client && bun run generate`) и проверяйте совместимость с Rust-слоем (`opencode-kit`, `opencode-plugin-spec`).
3. **Десктопные плагины и локали (`packages/desktop/plugins/`)**
   - JS-файлы плагинов компилируются в `.psbc`-байткод через `build.rs` при сборке десктопа; допустим только CommonJS (без ESM `import`/`export`), и пропсы UI должны присутствовать в `contract.json` (проверяется `guardrails.sh`).
   - В `locales/*.json` меняйте **только значения**, сохраняйте JSON-ключи (например, `"settings.links.opencode"`) и не трогайте названия внешних тарифов вроде `OpenCode Go` / `OpenCode Console`.
4. **Брендинг в контексте модели**
   - В модель уходят не только системные промпты (`system.txt`, `gpt*.txt`, `trinity.txt`), но и описания инструментов (`app_control.rs`, `plugins/*/init.js`) и описания скиллов (`skill.ts`, `rune-ui/SKILL.md`).
   - Избегайте отрицательных формулировок вроде `never "OpenCode"` (модель начинает цитировать запрещённое слово).
   - При изменении `packages/core/src/plugin/system-prompt/gpt.txt` синхронизируйте `packages/core/test/fixtures/recordings/session-runner/openai-chat-streams-text.json`, иначе упадёт `session-runner-recorded.test.ts`.

---

## 5. Сборка, CI и ограничения десктопа

- **Запрет тестов в `packages/desktop`:** `arch-check` строго запрещает `#[test]`, `#[cfg(test)]` и тестовые файлы в десктопном Rust-воркспейсе. Вся автопроверка на стороне Rust идёт через `bash scripts/guardrails.sh` (`14/14`), `cargo check` и `clippy.sh`.
- **Профиль сборки Windows и macOS:** используйте `release-thin` (`lto = "thin"`, `codegen-units = 16`). Полный `release` (`fat LTO`, `codegen-units = 1`) на Windows-раннере GitHub Actions собирается ~58+ минут и упирается в таймаут (см. [`package-anvil.ps1`](packages/desktop/apps/desktop/scripts/package-anvil.ps1) и [`.github/workflows/build-windows.yml`](.github/workflows/build-windows.yml)).

---

## 6. Чеклист перед коммитом и пересборкой

```bash
# 1. Тесты изменённых модулей Core / CLI
cd packages/core && bun test test/session-runner-recorded.test.ts test/session-runner.test.ts test/plugin/skill.test.ts

# 2. Общая проверка TS/lint (то же самое гоняет .husky/pre-push)
bun run check

# 3. Guardrails и проверка сборки Rust-десктопа (строго из packages/desktop!)
cd packages/desktop && bash scripts/guardrails.sh
cargo check --offline -p opencode-desktop --no-default-features --features "knobs,office"

# 4. Пересборка подписанного macOS-бандла и проверка встроенного CLI
bash packages/desktop/apps/desktop/scripts/package-anvil.sh
codesign --verify --deep --strict "../Anvil Code.app"
XDG_CONFIG_HOME=/tmp/ac-cfg XDG_DATA_HOME=/tmp/ac-data XDG_STATE_HOME=/tmp/ac-state \
  "../Anvil Code.app/Contents/Resources/opencode-cli" --version
```
