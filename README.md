# Сусід-помічник (Neighbor-Helper)

Гіперлокальна платформа мікродоручень (вигул тварин, доставка продуктів, дрібна побутова допомога) у радіусі **2 км**. Проєкт реалізується за підходом **Architecture & Specs as Code**.

**Стан:** реалізовано бекенд (REST `/api/v1`, WebSocket `/ws/v1`, фонові воркери, підтвердження телефону через Telegram-бота (`mock`, long polling або вебхук), платіжний шлюз Stripe з офлайн-режимом `mock`) та PWA-клієнт у [`web/`](web/).

## Технологічний стек

| Шар | Технології |
| :--- | :--- |
| Backend | Node.js 22, TypeScript, Fastify 5, `zod`, модульний моноліт |
| Primary DB | PostgreSQL 16 (`pg`, SQL-міграції); PII шифрується AES-256-GCM |
| In-Memory | Redis 7 (`ioredis`): сесії, геопозиції виконавців, черга повторів платежів |
| Object Storage | AWS S3 / LocalStack, Presigned URL |
| Тести | Vitest |
| Frontend | React, Vite, TypeScript, PWA з офлайн-чергою в IndexedDB |

## Огляд архітектури

Один процес Node.js обслуговує REST, WebSocket і фонові воркери. Діаграми C1–C3: [`spec/architecture-c4.md`](spec/architecture-c4.md).

```text
src/
├── config/        # Перевірка змінних середовища
├── shared/        # crypto, database, redis, s3, errors
├── modules/
│   ├── auth/      # Google OAuth 2.0, сесії
│   ├── users/     # Профіль, PII, Telegram-верифікація, GDPR-видалення
│   ├── orders/    # FSM, замовлення, присутність виконавця, пошук поблизу
│   ├── payments/  # Payment Saga, черга повторів, адаптер Stripe/mock, вебхуки
│   ├── disputes/  # Спори
│   ├── realtime/  # WebSocket /ws/v1
│   └── geo/       # Зворотне геокодування (Nominatim), GET /api/v1/geo/reverse
└── workers/       # SearchTimeout, AutoConfirm, PaymentRetry, StaleExecutor, TelegramPolling
migrations/        # SQL-міграції
web/               # PWA-клієнт (окремий npm-пакет)
```

Ключові сценарії: замовлення проходить FSM `PENDING_PAYMENT → SEARCHING → ACCEPTED → IN_PROGRESS → PENDING_CONFIRMATION → COMPLETED` (або `CANCELLED` / `DISPUTED`); кошти блокуються, списуються та повертаються через Payment Saga.

**Ще не реалізовано:** виплати виконавцям через Stripe Connect (`PAYOUT` симулюється у `mock` і `sandbox`, у `production` відхиляється).

## Швидкий старт

Потрібні Node.js **22.12+** та Docker із Compose.

1. Скопіюйте шаблон конфігурації та задайте в `.env` `LOCALSTACK_AUTH_TOKEN` (безкоштовний токен із `app.localstack.cloud`) і `GOOGLE_CLIENT_ID`:
   ```bash
   cp .env.example .env
   ```
2. Підніміть PostgreSQL, Redis і LocalStack (`s3-init` створить бакет, lifecycle та CORS):
   ```bash
   docker compose up -d
   docker compose ps
   ```
3. Встановіть залежності та застосуйте міграції:
   ```bash
   npm install
   npm run migrate
   ```
4. Запустіть сервер і перевірте його:
   ```bash
   npm run dev
   curl http://localhost:3000/health
   ```

### PWA-клієнт

1. У `.env` бекенду `APP_URL=http://localhost:5173` (origin клієнта в CORS S3-бакета). Після зміни виконайте `docker compose up s3-init` і перезапустіть бекенд.
2. У Google Cloud Console додайте `http://localhost:5173` в **Authorized JavaScript origins** вашого OAuth-клієнта.
3. Налаштуйте та запустіть клієнт:
   ```bash
   cd web
   cp .env.example .env   # VITE_GOOGLE_CLIENT_ID = GOOGLE_CLIENT_ID бекенду
   npm install
   npm run dev            # http://localhost:5173
   ```

У dev-режимі доступні вставка Google ID Token і кнопка імітації Telegram-бота: вона з'являється після «Підтвердити через Telegram», лише коли сервер працює з `TELEGRAM_BOT_MODE=mock` (і потребує порожнього `TELEGRAM_WEBHOOK_SECRET`). Service Worker працює лише у збірці: `npm run build && npm run preview`. Для двох ролей одночасно потрібні два акаунти в різних профілях браузера. Геолокація та Service Worker на телефоні вимагають HTTPS.

Перевірки клієнта: `npm run typecheck`, `npm test`, `npm run build`.

### Тести та збірка

```bash
npm test          # unit та інтеграційні; потрібен запущений docker compose
npm run typecheck
npm run build && npm start
```

Інтеграційні тести перестворюють окрему БД `neighbor_helper_test`, використовують Redis DB 15 і бакет `neighbor-reports`; очікують типові порти та облікові дані з `.env.example`.

### Ролі для локальної перевірки

**Замовник і виконавець** — підтвердіть телефон: без цього не можна ні створити доручення (`403 PHONE_NOT_VERIFIED`), ні вийти на лінію. Двом акаунтам потрібні різні номери, `chat.id` та `from.id`. У режимі `TELEGRAM_BOT_MODE=mock` бот не потрібен: ви самі надсилаєте оновлення у вебхук (якщо задано `TELEGRAM_WEBHOOK_SECRET`, додайте заголовок `X-Telegram-Bot-Api-Secret-Token`).

```bash
# 1. Токен (session_token – з POST /api/v1/auth/google)
curl -X POST http://localhost:3000/api/v1/me/phone/telegram-link -H "Authorization: Bearer <session_token>"

# 2. /start <token>
curl -X POST http://localhost:3000/api/v1/webhooks/telegram -H "Content-Type: application/json" \
  -d '{"message":{"chat":{"id":1,"type":"private"},"from":{"id":1},"text":"/start <token>"}}'

# 3. Власний контакт: contact.user_id = from.id
curl -X POST http://localhost:3000/api/v1/webhooks/telegram -H "Content-Type: application/json" \
  -d '{"message":{"chat":{"id":1,"type":"private"},"from":{"id":1},"contact":{"phone_number":"+380671234567","user_id":1}}}'
```

**Модератор** — маршруту призначення немає, прапорець задається в БД перед входом (ролі кешуються в сесії):

```sql
UPDATE users SET is_moderator = TRUE WHERE user_guid = '<guid>';
```

## Telegram-бот (ADR_009)

| Режим `TELEGRAM_BOT_MODE` | Коли | Що потрібно |
| :--- | :--- | :--- |
| `mock` (типовий) | тести, розробка без бота | нічого |
| `polling` | справжній бот на машині розробника, без публічного HTTPS | токен та ім'я бота |
| `webhook` | розгорнутий сервер | токен, ім'я бота, секрет, публічний HTTPS |

### Створення бота

У Telegram напишіть [@BotFather](https://t.me/BotFather): `/newbot`, задайте назву та ім'я (закінчується на `bot`). Для розробки створіть **окремий** бот, не продакшенний. Токен є секретом: тримайте його лише в `.env` чи сховищі секретів.

### Локально (`polling`)

1. У `.env`:
   ```bash
   TELEGRAM_BOT_MODE=polling
   TELEGRAM_BOT_TOKEN=<токен від BotFather>
   TELEGRAM_BOT_USERNAME=<ім'я бота без @>
   WORKERS_ENABLED=true
   ```
2. Перезапустіть бекенд (`npm run dev`) і клієнт.
3. У профілі натисніть «Підтвердити через Telegram» (бот відкриється в новій вкладці) → **Start** → «Поділитися номером телефону». Статус у застосунку оновиться сам.

Вебхук `/api/v1/webhooks/telegram` у цьому режимі вимкнений. Опитувати бота може лише один процес. `HTTP 409` у логах означає другий процес або зареєстрований вебхук; зняти вебхук:

```bash
curl "https://api.telegram.org/bot<токен>/deleteWebhook"
```

### Продакшен (`webhook`)

1. Задайте `TELEGRAM_BOT_MODE=webhook`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` і `TELEGRAM_WEBHOOK_SECRET` (наприклад, `openssl rand -hex 32`).
2. Після запуску сервера один раз зареєструйте вебхук (потрібен HTTPS із дійсним сертифікатом):
   ```bash
   curl "https://api.telegram.org/bot<токен>/setWebhook" \
     -H "Content-Type: application/json" \
     -d '{"url":"https://<домен>/api/v1/webhooks/telegram","secret_token":"<TELEGRAM_WEBHOOK_SECRET>","allowed_updates":["message"]}'
   ```
3. Перевірте: `curl "https://api.telegram.org/bot<токен>/getWebhookInfo"`.

Telegram передає секрет у заголовку `X-Telegram-Bot-Api-Secret-Token`; запит без нього отримує `401`.

## Платежі (ADR_013)

| Режим `PAYMENT_GATEWAY_MODE` | Гроші | Що потрібно | Як підтверджується холд |
| :--- | :--- | :--- | :--- |
| `mock` (типовий) | немає | нічого | одразу (`PAYMENT_MOCK_HOLD=sync`) або кнопкою (`async`) |
| `sandbox` | тестові | безкоштовний акаунт Stripe, Test Mode | Stripe Checkout + вебхук |
| `production` | справжні | бойовий акаунт Stripe | Stripe Checkout + вебхук |

`PAYOUT` у `mock` і `sandbox` симулюється (`gateway_tx_id = sim_po_…`), у `production` відхиляється: виплати потребують Stripe Connect.

### Mock

Типовий режим: `POST /orders` одразу дає `SEARCHING`.

* `PAYMENT_MOCK_HOLD=async` – замовлення чекає в `PENDING_PAYMENT`; на картці замовника в dev-клієнті є кнопки «Оплатити (mock)» та «Відхилити» (або `POST /api/v1/orders/{id}/mock-payment` з `{"outcome":"succeeded"}`).
* `PAYMENT_MOCK_FAIL=hold` – відмова картки (`402`). `PAYMENT_MOCK_FAIL=capture` / `payout` / `refund` – крок потрапляє в `queue:payment_retries`; приберіть значення й перезапустіть сервер, щоб `PaymentRetryWorker` довершив його.

### Sandbox (Stripe Test Mode)

1. Зареєструйтесь на `dashboard.stripe.com` (активація бізнесу для Test Mode не потрібна) і візьміть **Secret key** (`sk_test_…`).
2. Встановіть Stripe CLI та перенаправте вебхуки на локальний сервер; команда виведе `whsec_…`:
   ```bash
   stripe login
   stripe listen --forward-to localhost:3000/api/v1/webhooks/payments --events payment_intent.amount_capturable_updated,checkout.session.expired,payment_intent.succeeded,payment_intent.canceled,charge.refunded,refund.failed
   ```
3. У `.env` задайте `PAYMENT_GATEWAY_MODE=sandbox`, `PAYMENT_GATEWAY_URL=https://api.stripe.com`, `PAYMENT_GATEWAY_SECRET=sk_test_…`, `PAYMENT_WEBHOOK_SECRET=whsec_…` та перезапустіть бекенд. `APP_URL` – адреса клієнта, на яку повертає Checkout.
4. Картки: `4242 4242 4242 4242` – успіх, `4000 0000 0000 0002` – відмова (будь-які майбутній строк і CVC).

Сума в UAH має бути не меншою за мінімум Stripe (близько 0,50 USD, беріть від 25 грн). Для розгорнутого сервера вебхук `https://<домен>/api/v1/webhooks/payments` з тими самими подіями додається в Dashboard. Без доставки вебхуків оплачене замовлення перейде в `SEARCHING` лише при перевірці тайм-ауту оплати (30 хв).

## Основні змінні середовища

Повний шаблон: [`.env.example`](.env.example).

| Змінна | Призначення | Значення в шаблоні |
| :--- | :--- | :--- |
| `NODE_ENV`, `PORT` | Режим і порт сервера | `development`, `3000` |
| `APP_URL` | Origin фронтенду для CORS (API в `production`, S3) | `http://localhost:5173` |
| `WORKERS_ENABLED` | Запуск усіх фонових воркерів, зокрема `StaleExecutorWorker` | `true` |
| `DATABASE_URL` | Підключення до PostgreSQL | локальний контейнер |
| `REDIS_URL` | Підключення до Redis | `redis://localhost:6379` |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET` | Об'єктне сховище | LocalStack, `neighbor-reports` |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Доступ до S3 | тестові значення |
| `LOCALSTACK_AUTH_TOKEN` | Токен LocalStack | порожньо |
| `PII_ENCRYPTION_KEY` | Ключ AES-256-GCM (64 hex-символи) | **замінити** |
| `GOOGLE_SUB_HASH_PEPPER`, `PHONE_HASH_PEPPER` | Секрети для хешів пошуку | **замінити** |
| `GOOGLE_CLIENT_ID` | OAuth-клієнт Google | **замінити** |
| `TELEGRAM_BOT_MODE` | `mock` (без запитів до Telegram), `polling` або `webhook` | `mock` |
| `TELEGRAM_BOT_USERNAME` | Ім'я бота без `@`; у `polling` і `webhook` обов'язково задати ім'я свого бота | порожньо (у `mock` – `neighbor_helper_bot`) |
| `TELEGRAM_BOT_TOKEN` | Токен від @BotFather; обов'язковий у `polling` і `webhook` | порожньо |
| `TELEGRAM_WEBHOOK_SECRET` | Секрет вебхука; обов'язковий у `webhook`, а в `production` також у `mock` | порожньо |
| `GEOCODER_URL` | Nominatim для `GET /geo/reverse` (ADR_014); порожній рядок вимикає. Отримує координати обраних точок | `https://nominatim.openstreetmap.org` |
| `PAYMENT_GATEWAY_MODE` | `mock`, `sandbox` або `production` | `mock` |
| `PAYMENT_GATEWAY_URL`, `PAYMENT_GATEWAY_SECRET` | API Stripe та secret key | `https://api.stripe.com`, порожньо |
| `PAYMENT_WEBHOOK_SECRET` | Signing secret вебхука | порожньо |
| `PAYMENT_MOCK_HOLD`, `PAYMENT_MOCK_FAIL` | Поведінка `mock`-режиму | `sync`, порожньо |

Значення секретів із шаблону придатні лише для локальної розробки.

## Правила для ШІ-асистентів та розробників

1. Перед генерацією схеми БД, API або бізнес-логіки обов'язково прочитай [`spec/nfr.md`](spec/nfr.md), [`spec/architecture-c4.md`](spec/architecture-c4.md) та відповідні ADR із [`spec/adr/`](spec/adr/) (`ADR_001`–`ADR_014`).
2. Дотримуйся принципу **еволюційного моноліту**: не додавай мікросервіси, брокери повідомлень або додаткові СУБД, якщо навантаження не перевищує поріг масштабування з `spec/nfr.md`.
3. Будь-які зміни в стеку, протоколах або структурі зберігання даних фіксуй новим ADR у `spec/adr/` (`ADR_015_...` і далі).

Детальні інструкції для ШІ-розробника: [`CLAUDE.md`](CLAUDE.md).

## Специфікації

| Документ | Зміст |
| :--- | :--- |
| [fr.md](spec/fr.md) | Функціональні вимоги та матриця прав |
| [nfr.md](spec/nfr.md) | Нефункціональні вимоги |
| [architecture-c4.md](spec/architecture-c4.md) | Діаграми C1–C3 |
| [data-model.md](spec/data-model.md) | ER-діаграма, SQL, ключі Redis і S3 |
| [api-v1.md](spec/api-v1.md) | REST `/api/v1` та WebSocket `/ws/v1` |
| [order-fsm.md](spec/processes/order-fsm.md) | Автомат станів і таймери |
| [payment-saga.md](spec/processes/payment-saga.md) | Платіжна сага та повтори |
| [photo-offline-sync.md](spec/processes/photo-offline-sync.md) | Фотозвіт і офлайн-черга |

## Architecture Decision Records

| ADR | Рішення |
| :--- | :--- |
| [ADR_001](spec/adr/ADR_001_Architecture.md) | Модульний моноліт |
| [ADR_002](spec/adr/ADR_002_Frontend.md) | PWA (React) замість нативних застосунків |
| [ADR_003](spec/adr/ADR_003_DB.md) | PostgreSQL |
| [ADR_004](spec/adr/ADR_004_Cache.md) | Redis: сесії, геопозиції, тимчасові ключі, черга |
| [ADR_005](spec/adr/ADR_005_Storage.md) | Фото в S3 та захист доказів |
| [ADR_006](spec/adr/ADR_006_Payments.md) | FSM, Payment Saga, повтори |
| [ADR_007](spec/adr/ADR_007_Privacy.md) | Ізоляція PII та GDPR |
| [ADR_008](spec/adr/ADR_008_Auth.md) | Google OAuth та сесії |
| [ADR_009](spec/adr/ADR_009_Phone_Uniqueness.md) | Telegram-верифікація та унікальність номера |
| [ADR_010](spec/adr/ADR_010_Idempotency.md) | `Idempotency-Key` |
| [ADR_011](spec/adr/ADR_011_Realtime_WebSocket.md) | WebSocket `/ws/v1` |
| [ADR_012](spec/adr/ADR_012_API_Protocol.md) | REST + JSON |
| [ADR_013](spec/adr/ADR_013_Payment_Gateway.md) | Stripe: режими, вебхуки, симульований `PAYOUT` |
| [ADR_014](spec/adr/ADR_014_Reverse_Geocoding.md) | Зворотне геокодування через бекенд-проксі (Nominatim) |
