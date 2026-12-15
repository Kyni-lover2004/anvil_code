<div align="center">

<br />

<img src="packages/desktop/apps/desktop/assets/icon-prod/art-512.png" alt="Anvil Code" width="88" height="88" />

<h1>Anvil Code</h1>

<p>
  <strong>Тёмный нативный клиент на Rust и Metal для ИИ-агентов разработки.</strong><br />
  Визуальная эстетика в духе Alow поверх открытого движка OpenCode.
</p>

<p>
  <code>Rust + Metal (Rune)</code> &nbsp;·&nbsp; <code>macOS Apple Silicon</code> &nbsp;·&nbsp; <code>60 fps UI</code> &nbsp;·&nbsp; <code>Native Computer Use</code>
</p>

<p>
  <a href="README.md">English</a> &nbsp;·&nbsp; <strong>Русский</strong>
</p>

<br />

</div>

---

## О проекте

**Anvil Code** объединяет бэкенд агентов OpenCode с нативным тёмным интерфейсом в духе [Alow](https://alow.me/): глубокие графитовые поверхности `#141414` / `#171717`, пиксель-арт анимации без визуального шума, структурированный выбор моделей и уровней мышления, аналитика контекста по ходам и нативная автоматизация macOS и браузера.

<br />

## Визуал и интерфейс

- **Стартовая заставка ковки** — при каждом запуске на фоне `#141414` появляется пиксельная наковальня с горящим кодом `< />`, по которой дважды бьёт молот с разлётом искр, после чего заставка плавно растворяется в рабочую область ([`splash.rs`](packages/desktop/apps/desktop/src/shell/view/splash.rs)).
- **Ночная палитра Alow** — обсидиановые поверхности (`#141414` фон, `#171717` панели, `#1c1c1c` капсулы), боковая панель с группировкой по папкам проектов (`#d4829c`) и автоматической одноразовой настройкой профиля `"anvil.visuals"` ([`themes.rs`](packages/desktop/crates/opencode-ui/src/themes.rs), [`stored.rs`](packages/desktop/features/settings/src/stored.rs)).
- **Компактный выбор моделей** — верхняя панель быстрых фильтров-пилюль (`All`, подключённые провайдеры с логотипами и счётчиками, изумрудный фильтр `Free`), секционные разделители с подсчётом, иконки семейств моделей и аккуратные правые бейджи источников и тегов (`Free`, `Latest`) без длинных приписок в одну строку ([`dialog.rs`](packages/desktop/crates/session-view/src/pickers/dialog.rs), [`models.rs`](packages/desktop/crates/session-view/src/pickers/host/models.rs)).
- **Цветовая шкала мышления** — нарастающие деления `bars_icon` и спокойные цветовые акценты для `Default`, `Low`, `Medium`, `High` и `XHigh` в кнопке композера, выпадающем меню и всплывающем `flyout`-окне ([`effort_style.rs`](packages/desktop/crates/session-view/src/pickers/effort_style.rs), [`view.rs`](packages/desktop/crates/session-view/src/pickers/view.rs), [`flyout.rs`](packages/desktop/crates/session-view/src/pickers/flyout.rs)).
- **Шапка-капсула, стартовый экран и обзор задачи** — переключатель `[ Обзор | Изменения | Превью | Терминал ]` ([`header.rs`](packages/desktop/apps/desktop/src/shell/view/header.rs)), правый ползунок навигации по сообщениям ([`tick_rail.rs`](packages/desktop/apps/desktop/src/shell/view/session/tick_rail.rs)), точечная матрица проекта ([`landing.rs`](packages/desktop/apps/desktop/src/shell/view/home/landing.rs)) и панель расхода токенов с кнопкой сжатия сессии ([`overview.rs`](packages/desktop/apps/desktop/src/shell/view/overview.rs)).

<br />

## Контекстный маскот на пиксельной поляне

Анимации в левом нижнем углу сайдбара не случайны — они напрямую связаны с тем, что сейчас делает агент в активной сессии ([`sidebar/meadow/`](packages/desktop/apps/desktop/src/shell/view/sidebar/meadow/mod.rs)):

| Состояние сессии | Источник сигнала | Поведение маскота и сцены |
| :--- | :--- | :--- |
| **Правка и сборка кода** | `edit`, `write`, `patch`, `codemode` | **Ковка (`forge`)** — Clawd бьёт молотком по пиксельной наковальне с раскалённым металлом и искрами |
| **Команды в терминале** | `shell`, `bash`, `!`-заметка | **Терминал (`shell`)** — работает рядом с мигающим экраном `>_` |
| **Чтение файлов** | `read`, `list`, `view`, `open_file` | **Чтение (`read`)** — держит пиксельный документ и водит взглядом по строкам |
| **Поиск / Браузер / GUI** | `grep`, `glob`, `websearch`, `browser_*`, `computer_*` | **Поиск (`scan`)** — прочёсывает поляну с пиксельной лупой |
| **Размышление** | Активный блок `Part::Reasoning` | **Думает (`think`)** — поднимает взгляд под анимированными облачками мыслей |
| **Подагенты** | `running_subagents` / `subagent` | **Команда (`agents`)** — по поляне бегают `1–3` мини-помощника |
| **Сжатие контекста** | `Message::Compaction` | **Сжатие (`compact`)** — ритмичная анимация сжатия `> <` |
| **Запрос разрешения / вопроса** | Открытый `Pending::Permission` / `Form` | **Ожидание (`?`)** — крабик замирает с плавающим вопросительным знаком `#ece2a8` |
| **Набор запроса** | Непустое поле ввода | **Наблюдение (`Peek`)** — выглядывает у левого края травы |
| **Завершение / Ошибка** | Успешный финал или `has_error` | **Финал / Сбой** — машет клетчатым флагом (`^ ^`) или трясётся (`x x` + `!`) |

<br />

## Архитектура и оптимизации

```
Anvil Code.app (macOS Bundle, com.anvilcode.desktop)
├── Нативная оболочка (Rust + Metal / Rune)
│   ├── shell/view/splash.rs               ── Пиксельная ковка на старте и плавный fade-out
│   ├── shell/view/sidebar/meadow/
│   │   ├── state.rs                       ── O(1)-чтение хвоста сессии (Tracked::untracked и Paused)
│   │   ├── art.rs                         ── Векторные пиксель-спрайты на базе Shape
│   │   └── mod.rs                         ── Частичная перерисовка RetainedRegion (33 мс / 90 мс)
│   ├── crates/session-view/src/pickers/
│   │   ├── dialog.rs и effort_style.rs    ── Панель провайдеров, чистые бейджи и шкала мышления
│   │   └── host/models.rs                 ── Кэшируемая фильтрация моделей и группы Free
│   ├── shell/view/{home/landing.rs, overview.rs, header.rs, session/tick_rail.rs}
│   └── plugin_host/native/computer_use.rs ── Асинхронный off-UI контроль macOS
├── Встроенный Client MCP и плагины браузера
│   ├── features/workspace-tools/rune_mcp  ── Ограничение UI-инструментов только локальной машиной
│   └── plugins/browser/{init.js,mcp.js}   ── Прекомпилированные .psbc действия браузера
└── Sidecar-движок
    └── sidecar/cli.rs                     ── Приоритет актуального v2 CLI над старым бинарником из PATH
```

### Основные технические решения

1. **Модульный рендер и минимальные перестройки дерева**
   - Маскот разнесён на `state.rs` (классификация активности), `art.rs` (пиксель-арт и пропсы) и `mod.rs` (`RetainedRegion`), соблюдая лимит репозитория до 800 строк на файл (`14/14` guardrails).
   - Инспектор сессии читает только последние `1–2` сообщения за `O(1)` через `Tracked::untracked` и `rune::tracked::Paused`, не вызывая лишних пересчётов окна на каждом токене стриминга.

2. **Асинхронный нативный Computer Use (`computer_*`)**
   - Модуль [`computer_use.rs`](packages/desktop/apps/desktop/src/plugin_host/native/computer_use.rs) реализует `computer_screenshot`, `computer_windows`, `computer_click`, `computer_type`, `computer_key`, `computer_scroll` и `computer_open_app` только для локальных сессий (`is_host_control_tool`).
   - Скриншоты (`screencapture` + `sips`), список окон (`CGWindowListCopyWindowInfo`) и ввод событий (`CGEvent`) выполняются в фоновых задачах `rune::task::spawn` без блокировки UI-потока.

3. **Расширенная автоматизация браузера (`browser_*`)**
   - В [`plugins/browser/mcp.js`](packages/desktop/plugins/browser/mcp.js) и [`init.js`](packages/desktop/plugins/browser/init.js) добавлены `browser_click`, `browser_fill`, `browser_press`, `browser_scroll` и `browser_wait` с привязкой к `@eN` accessibility-ссылкам.

4. **Релизная упаковка и замеры производительности**
   - Скрипт [`package-anvil.sh`](packages/desktop/apps/desktop/scripts/package-anvil.sh) собирает `--profile release-thin` (`OPENCODE_RUNE_BUILD_CHANNEL=stable`, `com.anvilcode.desktop`) с полным набором TCC-описаний в `Info.plist` и подписью бандла.
   - По headless-профилю Metal `--snap` (`1280×800`, 60 fps) среднее CPU-время кадра в собранном пакете составляет **`2.0–2.3 мс`** при `0` просадках свыше бюджета `16.67 мс`.

<br />

## Сборка и запуск (macOS Apple Silicon)

```zsh
# Релизная сборка, генерация Info.plist и подпись Anvil Code.app
bash packages/desktop/apps/desktop/scripts/package-anvil.sh

# Перезапуск приложения
killall opencode-desktop 2>/dev/null; open "../Anvil Code.app"
```

### Права macOS для Computer Use

Чтобы агенты могли делать снимки экрана и управлять интерфейсом, выдай **Anvil Code** разрешения в **Системные настройки → Конфиденциальность и безопасность**:

- **Запись экрана и системного звука** — для скриншотов и координат окон.
- **Универсальный доступ (Accessibility)** — для кликов, скролла и ввода с клавиатуры.

---

<p align="center">
  Собрано на базе <a href="https://github.com/anomalyco/opencode">OpenCode</a> — независимая кастомная сборка, не аффилированная с командой OpenCode.
</p>
