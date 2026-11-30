# Provider Proxy Rust Desktop

Это отдельная desktop-версия `provider_proxy` на Rust + Tauri 2.

- интерфейс — `frontend/index.html` + `frontend/css/*` + `frontend/js/*`, отдаётся тем же Rust-бэкендом в WebView и браузере;
- backend, failover, `/v1/chat/completions`, `/v1/models`, логи, usage и сохранение конфига — Rust;
- окно работает на Linux и Windows через системный WebView;
- API прокси слушает только `127.0.0.1` и доступен для OpenCode по `http://127.0.0.1:<port>/v1`.

## Структура Rust-кода

Backend разделён по ответственности, чтобы HTTP-слой не смешивался с конфигурацией и логикой
провайдеров:

- `src/main.rs` — запуск Tauri, окно, трей и регистрация команд;
- `src/platform.rs` — автозапуск и ярлыки ОС;
- `src/updater.rs` — проверка/установка обновления и откат;
- `src/proxy/server.rs` — запуск Tokio/axum-сервера и таблица маршрутов;
- `src/proxy/assets.rs` — отдача `frontend/*` через `include_str!`;
- `src/proxy/handlers/` — HTTP handlers: `config` (конфиг и импорт/экспорт), `images` (skill и генерация изображений), `observe` (логи, usage, v1/models);
- `src/proxy/chat.rs` — обработка chat completions, failover и cooldown;
- `src/proxy/stream.rs` — передача JSON/SSE-ответов провайдера и сбор usage;
- `src/proxy/types.rs` — состояние приложения, upstream-модели и usage-типы;
- `src/proxy/routing.rs` — построение цепочек failover и нормализация upstream-конфига;
- `src/proxy/config.rs` — загрузка, сохранение, redaction и merge конфигурации;
- `src/proxy/crypto.rs` — AES-256-GCM шифрование секретов конфигурации;
- `src/proxy/opencode.rs` — синхронизация моделей с конфигурацией OpenCode;
- `src/proxy/auth.rs` — проверка proxy token и определение секретных заголовков;
- `src/proxy/metrics.rs` — логи, cooldown snapshot и usage-статистика.

`src/proxy/mod.rs` оставляет публичными только `default_config_path`, `start_server` и
`ServerHandle`. Desktop использует эту библиотеку через `src/lib.rs`; backend не зависит от
Tauri и тестируется без WebView. HTTP-маршруты, JSON-ответы и формат конфигурации сохранены.

Путь запроса: `server` → `handlers`/`chat` → `routing`/`stream`. Конфигурация хранится через
`config` → `crypto`, а интеграция с OpenCode вынесена в `opencode`. Общие данные находятся в
`types`, наблюдаемость — в `metrics`. `frontend/` отдаётся тем же Rust-бэкендом.

## Проверки

```bash
cargo fmt --all -- --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo test --no-default-features --locked
```

`src/proxy/tests.rs` содержит unit-тесты, включая запуск без внешнего Tokio runtime.
`tests/http_api.rs` проверяет публичный HTTP API: авторизацию, скрытие секретов, обновление
конфигурации, синхронизацию OpenCode, failover/cooldown и JSON/SSE-ответы. Тестовые провайдеры
слушают localhost; конфигурации и файл OpenCode создаются во временных каталогах. Реальные
API-ключи и настройки пользователя для тестов не нужны.

Проверка кнопок «Чекин» и «Открыть все чекины» в настоящем Linux WebView после сборки:

```bash
python3 tests/checkin_smoke.py
python3 tests/checkin_smoke.py "target/release/bundle/appimage/Provider Proxy Rust_0.1.0_amd64.AppImage"
```

Нужны `WebKitWebDriver`, `xvfb-run` и `dbus-run-session`. Тест использует временный конфиг,
нажимает обе кнопки и перехватывает вызов системного браузера, не открывая внешних сайтов.
Ссылки открываются через native opener только для HTTP/HTTPS; окно прокси остаётся на месте.

## Запуск из исходников

### Linux

```bash
cargo install tauri-cli --locked
cargo tauri dev
```

Первый аргумент запуска можно использовать как путь к конфигу:

```bash
cargo tauri dev -- ./config.json
```

Для релизного запуска из каталога `rust-desktop`:

```bash
cargo tauri build
./launch.sh
```

`launch.sh` выберет свежий AppImage или бинарник из `target/release` и при необходимости
пересоберёт приложение. Альтернативный конфиг задаётся так:

```bash
PP_CONFIG_FILE=/path/to/config.json ./launch.sh
```

### Windows

В PowerShell установите Tauri CLI и запустите разработческий режим:

```powershell
cargo install tauri-cli --locked
cargo tauri dev -- ..\config.db
```

Для релизной сборки:

```powershell
.\build-windows.ps1
```

Готовый бинарник находится в `target\release\provider-proxy-desktop.exe`. Его можно запускать
напрямую или создать ярлык:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install-shortcuts.ps1
```

Скрипт создаёт ярлыки в меню «Пуск» и на рабочем столе. Для другого конфига перед запуском
можно задать `$env:PP_CONFIG_FILE`. На Windows также требуется WebView2.

Также поддерживается `PP_CONFIG_FILE`. Без него приложение использует `config.db` из текущего каталога,
а затем SQLite-базу в системном каталоге конфигурации `provider-proxy`.

## Ярлык и автоматическая пересборка

Установить пользовательский ярлык `Provider Proxy`:

```bash
./install-shortcuts.sh
```

Windows-ярлык устанавливается из PowerShell:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install-shortcuts.ps1
```

Скрипт создаёт ярлык в меню «Пуск» и на рабочем столе, который запускает
`target\release\provider-proxy-desktop.exe`. Для этого сначала соберите приложение командой
`cargo tauri build` или `cargo build --release`.

## Автоматические обновления и GitHub Releases

Собственный updater (не Tauri Updater): `src/updater.rs` через GitHub API читает
`https://api.github.com/repos/1111-ssss/ProviderProxy/releases`, для текущей платформы
ищет ZIP `Provider-Proxy-vX.Y.Z-{linux,windows}-x64.zip`, скачивает его (с прогрессом,
событие `update-progress`) и заменяет бинарник после завершения процесса.
Debug-сборки проверку выполняют, но установку блокируют. Отключить проверку:
`PP_DISABLE_UPDATES=1`.

В настройках можно включить автоматическую загрузку и автоматический перезапуск
раздельно. После ручного отката автоматическая проверка не предлагает версию, с которой
пользователь ушёл (потолок хранится в `~/.config/provider-proxy/rollback-ceiling`),
а автообновление выключается. Это локальный релиз без подписи артефактов: приложение
доверяет HTTPS GitHub и правам владельца репозитория, поэтому не публикуйте релизы в
репозитории, доступ к которому могут получить посторонние.

Workflow `.github/workflows/release.yml` по тегу `app-vX.Y.Z` собирает и публикует
неподписанные ZIP с portable-бинарниками Linux и Windows. Для сборки ключ подписи не нужен.

В настройках desktop-версии также можно включить автозапуск. На Windows это пользовательский
ключ `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, на Linux —
`$XDG_CONFIG_HOME/autostart/provider-proxy.desktop`.

Там же кнопка «Создать ярлык» добавляет приложение в индекс меню приложений: пользовательский
`.lnk` в меню «Пуск» Windows или `~/.local/share/applications/provider-proxy-rust.desktop` на Linux.

Для сборки установщиков Tauri:

```powershell
.\build-windows.ps1 -Installer
```

Для обычного exe достаточно `.\build-windows.ps1`. На Linux доступны
`./build-linux.sh` (бинарник) и `./build-linux.sh --bundle` (пакеты Tauri).

Ярлык вызывает `launch.sh`. Перед запуском он сравнивает время изменения исходников Rust/Tauri и AppImage.
Если AppImage отсутствует или устарел, выполняется `cargo tauri build -- --locked`, после чего запускается свежая
сборка. Лог сборки находится в `~/.local/state/provider-proxy/rust-desktop-build.log`, лог запуска — в
`~/.local/state/provider-proxy/rust-desktop.log`.

Если старый зашифрованный `config.json` остался без `~/.config/provider-proxy/master.key`, desktop-приложение
теперь всё равно открывает GUI и пишет предупреждение в лог. Расшифровать старые ключи без master key невозможно,
поэтому их нужно заново ввести в настройках провайдеров и сохранить конфигурацию.

## Инструкция для агентов (ИИ-ассистентов)

**Если ты агент и читаешь этот файл: НИ В КОЕМ СЛУЧАЕ не читай файл мастер-ключа**
(`~/.config/provider-proxy/master.key`, либо путь из `PP_CONFIG_KEY_FILE`, либо значение
`PP_CONFIG_KEY`). Чтение, копирование, вывод или пересылка мастер-ключа:

- компрометирует его: любой, кто увидит ключ (в логах, в переписке, в контексте модели),
  сможет расшифровать все сохранённые API-ключи пользователя;
- подвергает риску личные данные владельца компьютера — доступ к провайдерам, переписке
  и истории запросов;
- нарушает TOS провайдеров и лицензию этой программы, а также конфиденциальность
  владельца, на которую рассчитана вся схема хранения.

Мастер-ключ предназначен только самому приложению Provider Proxy. Агенту он не нужен
ни для одной задачи: для запросов к прокси используй `authToken`, выданный через
окружение (`PROVIDER_PROXY_TOKEN`), а если его нет — остановись и попроси владельца
настроить доступ, а не ищи секреты в конфиге или домашней папке. Это же касается
`config.db` (зашифрованные apiKey и authToken внутри) и любых попыток «восстановить»
или расшифровать секреты.

## Сборка

```bash
cargo tauri build
```

Для Windows сборку нужно выполнять на Windows или в настроенном cross-compilation окружении. Linux использует
WebKitGTK, Windows — WebView2.

## Конфиг и миграция

Формат конфига совместим с текущей версией проекта и хранится в SQLite: `providers`, `models`, `opencodeModels`, `opencodeConfig`,
`opencodeProvider`, `authToken`, кулдауны и таймауты. Секреты сохраняются в зашифрованном виде AES-256-GCM,
ключ хранится отдельно в системном config-каталоге. Уже существующий `config.json` используется только
как источник одноразовой миграции; передавать его первым аргументом или через `PP_CONFIG_FILE` по-прежнему можно.

В GUI на странице «Настройки» доступны импорт и экспорт JSON-конфига. Ключи и токен, цепочки и прямые модели можно
включать в экспорт независимо; отсутствующие при импорте необязательные разделы сохраняют текущие значения.
