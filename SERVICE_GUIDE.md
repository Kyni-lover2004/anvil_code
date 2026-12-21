# Service & Sidecar Agent Guide (Anvil Code)

Руководство для агентов, дорабатывающих серверную часть (`packages/core`, `packages/cli`, `packages/server`) и её интеграцию с нативным клиентом (`packages/desktop`). Содержит инварианты, нарушение которых уже приводило к потере проектов/моделей, конфликту портов с OpenCode и падению расширений.

---

## 1. Изоляция сервиса и совместимость с установленным OpenCode

Собирайте встроенный CLI с `OPENCODE_CHANNEL=anvil`, а десктоп с `OPENCODE_RUNE_BUNDLE_ID=com.anvilcode.desktop`. Оба параметра задаются при сборке.

- Сервер хранит регистрацию в `<XDG_STATE_HOME>/anvil-code/service-anvil.json` и использует порт 29089 по умолчанию. Старый демон может продолжать работу после выхода из GUI. Не переключайте новый клиент на порт 4096 или системную команду `opencode`.
- Десктоп хранит свои данные в `anvil-code.stable`, движки в `com.anvilcode.engines`. Системная команда для установленного через меню CLI на macOS называется `anvil`. Для подключения к указанному серверу используйте `ANVIL_PASSWORD`.
- SSH и WSL ищут CLI Anvil в PATH или по пути `~/.anvil/bin/anvil`. Сборка для удалённой системы должна выдавать версию с `-anvil.`. Автоустановка чужого сервера выключена.
- Проверяйте версию CLI после пересборки. В `opencode-cli.version` и в бинарнике должен быть один и тот же идентификатор с коротким SHA. Использование постоянной версии для разных коммитов оставляет старую копию в кеше десктопа.

## 2. База данных, папки и модели пользователей

1. **Отдельный профиль и однократный импорт истории**
   - [Профиль](packages/util/src/profile.ts) задаёт каталог `anvil-code` для данных, кеша, состояния и конфигурации. Читайте `anvil.json` и `anvil.jsonc`, в проектах используйте `.anvil/`. Общие файлы проекта вроде `AGENTS.md` остаются доступными.
   - В новой БД `<XDG_DATA_HOME>/anvil-code/opencode.db` [миграция](packages/core/src/database/migration.ts) один раз импортирует проекты и историю V2 из `<XDG_DATA_HOME>/opencode/opencode.db`. Источник подключается для чтения. Без переопределений XDG корень данных равен `~/.local/share`. Это также относится к профилю пользователя Windows.
   - При сбое импорта транзакция откатывается. Повторный запуск повторяет попытку. Если старой базы нет или есть только V1, создаётся пустой профиль. Удалять новую базу для повторного импорта нельзя — в ней уже могут быть новые чаты.
   - Настройки, авторизация, выданные права, команды запуска и задания не переносятся. Настройте провайдеров заново. Текст переписки и вложения сохраняются в исходном виде.
2. **Ограничения SQLite для macOS**
   - На macOS `bun:sqlite` использует системную `libsqlite3.dylib`, а не встроенную в Bun ([`packages/core/AGENTS.md`](packages/core/AGENTS.md)).
   - Запрещены конструкции новее SQLite 3.39.4 (без `->`, `->>`, `unixepoch()`, `concat()`, `string_agg()`, `jsonb_*`). Локальные тесты на свежих ОС этого не поймают, но старые macOS упадут.
3. **Изоляция тестов и ручных прогонов**
   - Никогда не гоняйте экспериментальный сервер поверх реальных профилей `anvil-code` и `opencode`.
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

## 6. Обновления и проверка перед выпуском

Панель, меню и настройки используют [один механизм обновления](packages/desktop/apps/desktop/src/surfaces/anvil_updater.rs). При включённой автопроверке он проверяет релиз при запуске и затем через десять минут после ответа об отсутствии обновления или ошибки. Нажатие загружает пакет, проверяет размер и SHA-256, запрашивает штатное согласие окон на выход и запускает установку. Отмену выхода можно снять повторным нажатием без новой загрузки.

Сборки из `main` публикуют два тега, `windows-latest` для Windows x64 и `macos-latest` для Apple Silicon. Метки `anvil-commit`, `anvil-build`, `anvil-asset` и `anvil-sha256` в теле релиза должны соответствовать загруженному файлу. Номер запуска сравнивается только внутри одной платформы. Клиенту нужен доступ к GitHub Releases без авторизации.

Команды из корня репозитория выполняются в отдельных подоболочках.

```bash
(cd packages/core && bun test test/anvil-history.test.ts test/database-migration.test.ts test/session-runner.test.ts test/plugin/skill.test.ts)
(cd packages/cli && bun test test/anvil-profile.test.ts test/env.test.ts test/service-config.test.ts)
bun run check
(cd packages/desktop && bash scripts/guardrails.sh && cargo check --offline -p opencode-desktop --no-default-features --features "knobs,office")
```

Для проверки перехода установите сборку A, опубликуйте сборку B с другим коммитом и большим номером запуска. На каждой ОС проверьте один клик, отмену при активной работе, перезапуск, версию сервера и отсутствие повторного предложения B. Проверьте этот же сценарий при запущенном OpenCode. На Windows отдельно проверьте установленный и portable-варианты.
