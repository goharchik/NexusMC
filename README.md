# NexusMC

Лаунчер Minecraft Java Edition для Windows x64. Ядро написано на Rust, интерфейс работает в WebView2.

[Скачать для Windows](https://github.com/goharchik/NexusMC/releases/download/v1.1.0/NexusMC-Setup.exe) · [Сайт](https://goharchik.github.io/NexusMC/) · [Все выпуски](https://github.com/goharchik/NexusMC/releases) · [Сборки](https://github.com/goharchik/NexusMC/actions/workflows/windows.yml) · [Сообщить об ошибке](https://github.com/goharchik/NexusMC/issues)

![Главное окно с демонстрационными профилями](docs/home.jpg)

## Что нового в 1.1.0

- В «Аккаунтах» появился вход через Ely.by с поддержкой 2FA. Пароль отправляется напрямую в Ely.by. После перезапуска нужно войти снова. Для игровых сессий на совместимых серверах при первом запуске скачивается [authlib-injector 1.2.8](https://github.com/yushijinhun/authlib-injector/releases/tag/v1.2.8) с проверкой SHA-256. Устанавливайте только доверенные моды, поскольку они выполняются в процессе игры.
- Каталог Modrinth автоматически загружает следующие страницы, пока открыт. Для установки файла нужно выбрать проект.
- Параметры памяти показывают установленную и доступную ОЗУ по данным Windows.

## Установка

1. Скачайте NexusMC-Setup.exe из Releases. Если хотите проверить файл, сравните результат `Get-FileHash .\NexusMC-Setup.exe` со строкой установщика в SHA256SUMS.txt.
2. Выберите папку. Мастер проверит WebView2 и при необходимости загрузит его с сайта Microsoft.
3. Откройте «Аккаунты», добавьте профиль и создайте сборку в разделе «Версии».

Профили по умолчанию хранятся в `%USERPROFILE%\.nexusmc`. Локальные аккаунты и скины не заменяют авторизацию Microsoft. Для серверов с проверкой лицензии требуется поддерживаемая авторизация. Игра и лицензия в комплект не входят.

## Возможности

- Независимые настройки Java, памяти, окна и модов для каждой сборки.
- Каталог Modrinth, установка модов, шейдеров и ресурс-паков.
- Импорт и экспорт сборок .nexuspack, управление серверами и резервные копии миров.
- Акриловые панели, смена оформления, режим для слабых ПК.
- Управление запущенными играми и подсказки при вылетах.

## Сборка из исходников

Понадобятся Windows x64, Rust stable MSVC, Visual Studio Build Tools с C++ и Windows SDK, JDK 21 с javac в PATH и WebView2 Runtime для проверки интерфейса.

```powershell
git clone https://github.com/goharchik/NexusMC.git
Set-Location NexusMC
cargo test --locked --release
.\build-rust.ps1
```

Установщик появится в dist/NexusMC-Setup.exe. Для запуска без установки при наличии WebView2 используйте `dist\NexusMC.exe --portable`. GitHub Actions собирает Windows-версию из исходников и публикует файлы при создании тега выпуска.

## Код и обновления

В [src](src) находится ядро и мастер установки, в [web](web) интерфейс, в [docs](docs) сайт GitHub Pages. Проверка обновлений обращается к отдельному сервису Cloudflare с номером версии и сборки. Её можно отключить в «Настройки → Обновления». Файлы GitHub Actions и сборки сервиса обновлений собираются отдельно. Закрытый ключ выпуска не входит в исходники.

Независимый проект. Не связан с Mojang Studios или Microsoft.
