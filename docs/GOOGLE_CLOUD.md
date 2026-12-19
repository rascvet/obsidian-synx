# Настройка Google Cloud для Synx

> **Кому это нужно.** Только тому, кто выпускает сборки Synx (мейнтейнеру) или собирает свою копию. Пользователям плагина ничего настраивать не нужно: они нажимают **Sign in**, вводят показанный код на google.com/device и подтверждают доступ. Автор Google Drive Sync тоже когда-то сделал такой проект (`red-formula-303406`); пользователи его просто не видели. Отличие в том, что Synx не нужен сервер поверх проекта.

Synx входит в Google сам, без промежуточного сервера: по коду на google.com/device (OAuth 2.0 device flow). Для этого нужен собственный OAuth-клиент в Google Cloud. Его идентификатор и секрет вшиваются в сборку плагина. Для клиентов, которые устанавливаются у пользователя, Google официально не считает этот секрет секретом.

Это делается один раз на всю сборку, а не для каждого пользователя. Займёт около 20 минут и ничего не стоит.

## 1. Проект и Drive API

1. Откройте [console.cloud.google.com](https://console.cloud.google.com) и войдите в аккаунт, который будет владельцем приложения.
2. Создайте проект, например `Synx`.
3. В меню **APIs & Services → Library** найдите **Google Drive API** и включите его (**Enable**).

## 2. Домашняя страница и политика конфиденциальности

Без адресов домашней страницы и политики конфиденциальности Google не переведёт приложение в production: кнопка **Publish app** неактивна. Обе страницы должны лежать на одном домене, который принадлежит вам. Страницы Synx лежат в папке `docs/site/` репозитория, их публикует на GitHub Pages workflow [`.github/workflows/pages.yml`](../.github/workflows/pages.yml).

1. В репозитории на GitHub откройте **Settings → Pages → Build and deployment** и выберите **Source: GitHub Actions**. Это делается один раз.
2. Влейте `docs/site/` в `master` или запустите workflow вручную: **Actions → Pages → Run workflow**. Дальше сайт обновляется сам при каждом изменении `docs/site/` в `master`.
3. Проверьте, что открываются обе страницы:
   - <https://rascvet.github.io/obsidian-synx/>
   - <https://rascvet.github.io/obsidian-synx/privacy.html>

Если собираете свою копию, замените `rascvet` своим именем на GitHub (или своим доменом) в адресах ниже и в ссылках внутри `docs/site/`.

Когда Synx начинает обращаться к другим данным или использовать их иначе, сначала обновите `docs/site/privacy.html`, а потом выпускайте версию. Этого требует политика Google для API.

## 3. Экран согласия (Google Auth Platform)

Откройте **Google Auth Platform**. Старая ссылка **APIs & Services → OAuth consent screen** ведёт туда же.

1. **Branding.** Google просит добавить домен в **Authorized domains** раньше, чем ссылки на него.

   | Поле | Значение |
   |---|---|
   | App name | `Synx` |
   | User support email | адрес, на который вы готовы отвечать; пользователи видят его на экране согласия |
   | App logo | не загружайте: с логотипом Google потребует проверку бренда |
   | Application home page | `https://rascvet.github.io/obsidian-synx/` |
   | Application privacy policy link | `https://rascvet.github.io/obsidian-synx/privacy.html` |
   | Application terms of service link | оставьте пустым, поле необязательное |
   | Authorized domains | `rascvet.github.io` |
   | Developer contact information | адрес для писем от Google |

2. **Audience:** тип **External**.
3. **Data Access → Add or remove scopes:** добавьте только `https://www.googleapis.com/auth/drive.file`. Консоль отнесёт его к категории non-sensitive. Других областей не добавляйте.
4. **Audience → Publish app**, статус **In production**. Это важно:
   - в статусе Testing войти могут только пользователи из списка тестировщиков, а refresh-токены истекают через 7 дней;
   - приложению только с non-sensitive областями проверка Google не требуется.

**Название на экране согласия.** Пока бренд не проверен, Google показывает пользователям вместо названия «Synx» домен приложения, то есть `rascvet.github.io`. Работе это не мешает. Проверка бренда для `drive.file` необязательна, но для неё нужно подтвердить владение доменом в Google Search Console. Для `rascvet.github.io` это делается через отдельный репозиторий `rascvet/rascvet.github.io`: файл подтверждения кладётся в его корень, а в Search Console добавляется ресурс с префиксом `https://rascvet.github.io/`. Примет ли Google такое подтверждение, в его документации не сказано. Если название на экране важно, надёжнее завести свой домен и перенести на него обе страницы.

## 4. OAuth-клиент

1. **Google Auth Platform → Clients → Create client**.
2. Тип приложения **TVs and Limited Input devices**, имя `Synx`.
3. После создания скопируйте **Client ID** и **Client secret**.

## 5. Сборка с клиентом

Секрет не коммитится в репозиторий: сборка берёт его снаружи.

**Локально.** Создайте в корне репозитория файл `google-oauth.local.json`. Он уже в `.gitignore`.

```json
{ "clientId": "1234567890-abc.apps.googleusercontent.com", "clientSecret": "GOCSPX-..." }
```

**Для релизов (CI).** Сборка релиза ([release.yml](../.github/workflows/release.yml)) берёт `SYNX_GOOGLE_CLIENT_ID` и `SYNX_GOOGLE_CLIENT_SECRET` из секретов окружения `release`: Settings → Environments → release → Environment secrets. Это окружение доступно только тегам версий (`[0-9]*.[0-9]*.[0-9]*`), поэтому запуск из любой ветки клиента не получает.

После этого `npm run build` вшивает клиент в `main.js`. Если клиента нет, сборка выводит предупреждение, а в настройках плагина вместо кнопки входа появляется объяснение.

## Что важно знать

- **Видимость файлов привязана к клиенту.** Область `drive.file` даёт приложению доступ только к файлам, созданным этим же OAuth-клиентом. Если клиента сменить, а значит и проект, Synx перестанет видеть уже загруженные файлы. Тогда понадобится повторная загрузка или импорт, как при переходе со старого плагина. Не удаляйте и не пересоздавайте клиент без необходимости.
- **Квоты.** Drive API бесплатен. Квоты по умолчанию рассчитаны на тысячи пользователей; их состояние видно в **APIs & Services → Drive API → Quotas**.
- **Отзыв доступа.** Пользователь может отозвать доступ Synx на [myaccount.google.com/permissions](https://myaccount.google.com/permissions). В плагине это делает кнопка «Disconnect Synx from your Google account»: она отзывает доступ для всех устройств. Обычный «Sign out» только забывает вход на этом устройстве.
- **Переход со старого плагина.** Файлы, загруженные Google Drive Sync 0.9, принадлежат клиенту его автора. Synx читает их один раз, через старый сервер входа, только в режиме импорта: раздел настроек «Moving from Google Drive Sync». Остальная работа идёт без этого сервера.
