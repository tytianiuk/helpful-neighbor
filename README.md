# Сусід-помічник (Neighbor-Helper)

Гіперлокальна платформа мікродоручень (вигул тварин, доставка продуктів, дрібна побутова допомога) у радіусі **2 км**. Проєкт реалізується за підходом **Architecture & Specs as Code**.

**Стан:** реалізовано бекенд (REST `/api/v1`, WebSocket `/ws/v1`, фонові воркери). PWA-клієнт — наступний етап.

## Технологічний стек

| Шар | Технології |
| :--- | :--- |
| Backend | Node.js 22, TypeScript, Fastify 5, `zod`, модульний моноліт |
| Primary DB | PostgreSQL 16 (`pg`, SQL-міграції); PII шифрується AES-256-GCM |
| In-Memory | Redis 7 (`ioredis`): сесії, геопозиції виконавців, черга повторів платежів |
| Object Storage | AWS S3 / LocalStack, Presigned URL |
| Тести | Vitest |
| Frontend (план) | React, Vite, TypeScript, PWA з офлайн-чергою в IndexedDB |

## Огляд архітектури

Один процес Node.js обслуговує REST, WebSocket і фонові воркери. Діаграми C1–C3: [`spec/architecture-c4.md`](spec/architecture-c4.md).

```text
src/
├── config/        # Перевірка змінних середовища
├── shared/        # crypto, database, redis, s3, errors
├── modules/
│   ├── auth/      # Google OAuth 2.0, сесії
│   ├── users/     # Профіль, PII, GDPR-видалення
│   ├── orders/    # FSM, замовлення, присутність виконавця, пошук поблизу
│   ├── payments/  # Payment Saga, черга повторів, заглушка шлюзу
│   ├── disputes/  # Спори
│   └── realtime/  # WebSocket /ws/v1
└── workers/       # SearchTimeout, AutoConfirm, PaymentRetry
migrations/        # SQL-міграції
```

Ключові сценарії: замовлення проходить FSM `PENDING_PAYMENT → SEARCHING → ACCEPTED → IN_PROGRESS → PENDING_CONFIRMATION → COMPLETED` (або `CANCELLED` / `DISPUTED`); кошти блокуються, списуються та повертаються через Payment Saga.

**Ще не реалізовано:** реальний платіжний адаптер (є заглушка, яка в `production` відмовляє), підтвердження телефону через API, `StaleExecutorWorker`, WebSocket-події `PING_LOCATION` / `NEW_NEARBY_ORDER` / `ORDER_TAKEN`, геосервіс, експорт персональних даних.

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

### Тести та збірка

```bash
npm test          # unit та інтеграційні; потрібен запущений docker compose
npm run typecheck
npm run build && npm start
```

Інтеграційні тести перестворюють окрему БД `neighbor_helper_test`, використовують Redis DB 15 і бакет `neighbor-reports`; очікують типові порти та облікові дані з `.env.example`.

### Ролі для локальної перевірки

Маршрутів для підтвердження телефону та призначення модератора ще немає, тому прапорці задаються в БД. Зробіть це перед входом або увійдіть повторно, бо ролі кешуються в сесії:

```sql
UPDATE users SET can_execute = TRUE  WHERE user_guid = '<guid>';  -- виконавець
UPDATE users SET is_moderator = TRUE WHERE user_guid = '<guid>';  -- модератор
```

## Основні змінні середовища

Повний шаблон: [`.env.example`](.env.example).

| Змінна | Призначення | Значення в шаблоні |
| :--- | :--- | :--- |
| `NODE_ENV`, `PORT` | Режим і порт сервера | `development`, `3000` |
| `APP_URL` | Origin фронтенду для CORS (API в `production`, S3) | `http://localhost:3000` |
| `WORKERS_ENABLED` | Запуск усіх фонових воркерів | `true` |
| `DATABASE_URL` | Підключення до PostgreSQL | локальний контейнер |
| `REDIS_URL` | Підключення до Redis | `redis://localhost:6379` |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET` | Об'єктне сховище | LocalStack, `neighbor-reports` |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Доступ до S3 | тестові значення |
| `LOCALSTACK_AUTH_TOKEN` | Токен LocalStack | порожньо |
| `PII_ENCRYPTION_KEY` | Ключ AES-256-GCM (64 hex-символи) | **замінити** |
| `GOOGLE_SUB_HASH_PEPPER`, `PHONE_HASH_PEPPER` | Секрети для хешів пошуку | **замінити** |
| `GOOGLE_CLIENT_ID` | OAuth-клієнт Google | **замінити** |
| `PAYMENT_GATEWAY_URL`, `PAYMENT_GATEWAY_SECRET` | Обов'язкові, але заглушка їх не використовує | приклад |

Значення секретів із шаблону придатні лише для локальної розробки.

## Правила для ШІ-асистентів та розробників

1. Перед генерацією схеми БД, API або бізнес-логіки обов'язково прочитай [`spec/nfr.md`](spec/nfr.md), [`spec/architecture-c4.md`](spec/architecture-c4.md) та відповідні ADR із [`spec/adr/`](spec/adr/) (`ADR_001`–`ADR_012`).
2. Дотримуйся принципу **еволюційного моноліту**: не додавай мікросервіси, брокери повідомлень або додаткові СУБД, якщо навантаження не перевищує поріг масштабування з `spec/nfr.md`.
3. Будь-які зміни в стеку, протоколах або структурі зберігання даних фіксуй новим ADR у `spec/adr/` (`ADR_013_...` і далі).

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
| [ADR_004](spec/adr/ADR_004_Cache.md) | Redis: сесії, геопозиції, черга |
| [ADR_005](spec/adr/ADR_005_Storage.md) | Фото в S3 та захист доказів |
| [ADR_006](spec/adr/ADR_006_Payments.md) | FSM, Payment Saga, повтори |
| [ADR_007](spec/adr/ADR_007_Privacy.md) | Ізоляція PII та GDPR |
| [ADR_008](spec/adr/ADR_008_Auth.md) | Google OAuth та сесії |
| [ADR_009](spec/adr/ADR_009_Phone_Uniqueness.md) | Унікальність номера телефону |
| [ADR_010](spec/adr/ADR_010_Idempotency.md) | `Idempotency-Key` |
| [ADR_011](spec/adr/ADR_011_Realtime_WebSocket.md) | WebSocket `/ws/v1` |
| [ADR_012](spec/adr/ADR_012_API_Protocol.md) | REST + JSON |
