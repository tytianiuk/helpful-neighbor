# Модель даних та схема сховищ 

## 1. Розподіл даних між сховищами (Polyglot Persistence)

* **PostgreSQL:** БД для операційних даних (`users`, `orders`, `saga_steps`, `disputes`, `audit_logs`) та ізольованих персональних даних (`pii_profiles`, `order_pii`), зашифрованих за алгоритмом AES-256.
* **Redis:** геоіндекс активних виконавців у радіусі 2 км (`GEO`), статус онлайн із автовидаленням за TTL, сесії та черга повторних фінансових операцій.
* **S3 / LocalStack:** фотозвіти виконання доручень із завантаженням через тимчасові Presigned URL (TTL 5 хв) та автоматичним видаленням об'єктів через 14 днів.

---

## 2. ER-діаграма

Персональні дані фізично відокремлені від бізнес-таблиць і зв'язуються виключно через анонімний `user_guid` або `order_id`.

```mermaid
---
config:
  theme: dark
---
erDiagram
    PII_PROFILES ||--|| USERS : "user_guid"
    USERS ||--o{ ORDERS : "customer_guid"
    USERS ||--o{ ORDERS : "executor_guid"
    ORDERS ||--o| ORDER_PII : "order_id"
    ORDERS ||--o{ SAGA_STEPS : "order_id"
    ORDERS ||--o| DISPUTES : "order_id"
    ORDERS ||--o{ AUDIT_LOGS : "order_id"
    ORDERS ||--o{ IDEMPOTENCY_KEYS : "order_id"

    PII_PROFILES {
        uuid user_guid PK
        text google_sub_hash UK
        bytea full_name_enc
        bytea phone_enc
        varchar phone_hash "HMAC-SHA256(phone); унікальний серед підтверджених"
        bytea home_address_enc
        boolean phone_verified
        timestamptz updated_at
    }

    USERS {
        uuid user_guid PK
        boolean can_execute
        boolean is_moderator
        boolean is_anonymized
        timestamptz created_at
    }

    ORDERS {
        uuid id PK
        uuid customer_guid FK
        uuid executor_guid FK
        varchar category
        text description
        int reward_amount
        varchar status
        double approx_lat
        double approx_lng
        varchar photo_s3_key
        varchar idempotency_key UK
        timestamptz search_expires_at
        timestamptz confirm_deadline_at
        timestamptz created_at
        timestamptz closed_at
    }

    ORDER_PII {
        uuid order_id PK
        bytea exact_address_enc
        timestamptz wiped_at
    }

    SAGA_STEPS {
        uuid id PK
        uuid order_id FK
        varchar step_type
        varchar status
        varchar gateway_tx_id
        int amount
        varchar idempotency_key UK
        text error_message
        timestamptz created_at
    }

    DISPUTES {
        uuid id PK
        uuid order_id FK
        uuid opened_by_guid FK
        uuid moderator_guid FK
        text reason
        varchar resolution
        timestamptz created_at
        timestamptz resolved_at
    }

    AUDIT_LOGS {
        uuid id PK
        uuid order_id FK
        uuid actor_guid
        varchar action
        jsonb metadata
        timestamptz created_at
    }

    IDEMPOTENCY_KEYS {
        uuid user_guid PK
        varchar idem_key PK
        varchar operation
        varchar request_hash
        uuid order_id FK
        int status_code
        jsonb response_body "без PII"
        timestamptz created_at
    }
```

---

## 3. SQL-схема

```sql
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Ізольований контур персональних даних (AES-256 на рівні застосунку)
CREATE TABLE pii_profiles (
    user_guid        UUID PRIMARY KEY,
    google_sub_hash  VARCHAR(64) UNIQUE NOT NULL, -- SHA-256 від Google sub для входу
    full_name_enc    BYTEA NOT NULL,
    phone_enc        BYTEA,
    phone_hash       VARCHAR(64), -- HMAC-SHA256(phone, PHONE_HASH_PEPPER); NULL, доки номер не вказано
    home_address_enc BYTEA,
    phone_verified   BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Унікальність підтвердженого номера: шифротекст phone_enc індексувати неможливо (випадковий IV),
-- тому порівняння йде за детермінованим HMAC. Непідтверджені номери не блокують один одного.
CREATE UNIQUE INDEX uq_pii_profiles_verified_phone_hash
    ON pii_profiles(phone_hash)
    WHERE phone_verified = TRUE AND phone_hash IS NOT NULL;

-- 2. Анонімні операційні профілі користувачів
CREATE TABLE users (
    user_guid     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    can_execute   BOOLEAN NOT NULL DEFAULT FALSE, -- стає TRUE після підтвердження телефону
    is_moderator  BOOLEAN NOT NULL DEFAULT FALSE,
    is_anonymized BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Доручення
CREATE TABLE orders (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_guid       UUID NOT NULL REFERENCES users(user_guid),
    executor_guid       UUID REFERENCES users(user_guid),
    category            VARCHAR(32) NOT NULL CHECK (category IN ('PET_WALKING', 'DELIVERY', 'HOUSEHOLD')),
    description         TEXT NOT NULL,
    reward_amount       INTEGER NOT NULL CHECK (reward_amount > 0), -- у копійках
    status              VARCHAR(32) NOT NULL CHECK (status IN (
                            'PENDING_PAYMENT',
                            'SEARCHING',
                            'ACCEPTED',
                            'IN_PROGRESS',
                            'PENDING_CONFIRMATION',
                            'COMPLETED',
                            'CANCELLED',
                            'DISPUTED'
                        )),
    approx_lat          DOUBLE PRECISION NOT NULL, -- округлені координати для стрічки 2 км
    approx_lng          DOUBLE PRECISION NOT NULL,
    photo_s3_key        VARCHAR(255),
    idempotency_key     VARCHAR(64) UNIQUE NOT NULL,
    search_expires_at   TIMESTAMPTZ, -- created_at + 15 хв
    confirm_deadline_at TIMESTAMPTZ, -- submitted_at + 2 год
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    closed_at           TIMESTAMPTZ
);

CREATE INDEX idx_orders_status ON orders(status);
CREATE INDEX idx_orders_customer ON orders(customer_guid);
CREATE INDEX idx_orders_executor ON orders(executor_guid) WHERE executor_guid IS NOT NULL;

-- 4. Ізольована точна адреса доручення
CREATE TABLE order_pii (
    order_id          UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    exact_address_enc BYTEA, -- обнуляється (NULL) після закриття замовлення або GDPR-запиту
    wiped_at          TIMESTAMPTZ
);

-- 5. Кроки Payment Saga
CREATE TABLE saga_steps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id        UUID NOT NULL REFERENCES orders(id),
    step_type       VARCHAR(24) NOT NULL CHECK (step_type IN ('HOLD', 'CAPTURE', 'PAYOUT', 'REFUND')),
    status          VARCHAR(24) NOT NULL CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'COMPENSATED')),
    gateway_tx_id   VARCHAR(128),
    amount          INTEGER NOT NULL CHECK (amount > 0), -- у копійках
    idempotency_key VARCHAR(64) UNIQUE NOT NULL,
    error_message   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_saga_steps_order ON saga_steps(order_id);

-- 6. Арбітраж спорів
CREATE TABLE disputes (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id       UUID UNIQUE NOT NULL REFERENCES orders(id),
    opened_by_guid UUID NOT NULL REFERENCES users(user_guid),
    moderator_guid UUID REFERENCES users(user_guid),
    reason         TEXT NOT NULL,
    resolution     VARCHAR(24) CHECK (resolution IN ('PAYOUT_EXECUTOR', 'REFUND_CUSTOMER')),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at    TIMESTAMPTZ
);

-- 7. Журнал аудит-подій
CREATE TABLE audit_logs (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id   UUID REFERENCES orders(id),
    actor_guid UUID, -- NULL для системних таймерів
    action     VARCHAR(64) NOT NULL,
    metadata   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_logs_order ON audit_logs(order_id);

-- 8. Збережені відповіді для Idempotency-Key (ADR_010)
CREATE TABLE idempotency_keys (
    user_guid     UUID NOT NULL,
    idem_key      VARCHAR(64) NOT NULL,
    operation     VARCHAR(64) NOT NULL,
    request_hash  VARCHAR(64) NOT NULL,
    order_id      UUID REFERENCES orders(id),
    status_code   INTEGER,  -- NULL, доки двофазна операція не завершена
    response_body JSONB,    -- без PII
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_guid, idem_key)
);
```

---

Системні записи `idempotency_keys` із `user_guid = 00000000-0000-0000-0000-000000000000` – оброблені вебхуки платіжного шлюзу (`idem_key = SHA-256(event.id)`, ADR_013). Для `saga_steps.gateway_tx_id` кроку `HOLD`: до підтвердження – ID Checkout Session, після – ID PaymentIntent.

---

## 4. Механізм видалення даних (GDPR) та захисту PII

1. Під час виконання замовлення сервіс розшифровує `order_pii.exact_address_enc` та `pii_profiles.phone_enc` замовника для іншої особи лише тоді, коли `orders.status` перебуває у станах `ACCEPTED`, `IN_PROGRESS` або `PENDING_CONFIRMATION` і запит робить призначений `executor_guid`. Винятки: власник отримує власні дані (`GET /me`, `GET /me/export`); модератор-неучасник бачить контакти сторін та адресу, поки замовлення в `DISPUTED` (`audit_logs.action = 'DISPUTE_CONTACTS_VIEWED'`). Експорт фіксується як `PERSONAL_DATA_EXPORTED`.
2. Після завершення або скасування фоновий обробник очищує `order_pii.exact_address_enc = NULL` і записує `wiped_at = NOW()`.
3. Транзакція видаляє рядок із `pii_profiles` за `user_guid`, встановлює `users.is_anonymized = TRUE` і очищує `order_pii` для всіх замовлень користувача. Після коміту з Redis видаляються його запис у `geo:executors`, ключ `executor:online:{user_guid}` та поточна сесія. У `disputes`, де користувач замовник або виконавець, `reason` замінюється на `[REDACTED]`. Поки хоча б один із таких спорів відкритий, видалення відхиляється (`409 ACTIVE_DISPUTE_EXISTS`, GDPR ст. 17(3)(e)). Історія в `orders`, `saga_steps` та `audit_logs` залишається цілісною, але повністю знеособленою.
4. Номер телефону після GDPR-видалення звільняється: `phone_hash` видаляється разом із рядком `pii_profiles`, тож інший акаунт може підтвердити цей номер.

---

## 5. Структури даних у Redis та S3

### Redis (Ключі та TTL)

| Ключ | Тип | Призначення | TTL |
| :--- | :--- | :--- | :--- |
| `geo:executors` | `GEO` | Координати (`lng`, `lat`) онлайн-виконавців із `PUT /executor/status`, `POST /executor/location` та `PING_LOCATION`; за ними обираються отримувачі `NEW_NEARBY_ORDER` / `ORDER_TAKEN`. Стрічка доручень у радіусі 2 км читається не звідси, а SQL-запитом у PostgreSQL | Без TTL; запис прибирають `OFFLINE`, `DELETE /me` та `StaleExecutorWorker` |
| `executor:online:{user_guid}` | `STRING` | Маркер активності виконавця; після зникнення ключа `StaleExecutorWorker` видаляє `user_guid` із `geo:executors` | `30 сек` |
| `session:{token_hash}` | `HASH` | Дані сесії (`user_guid`, `can_execute`, `is_moderator`) | `7 днів` |
| `tg_verify:{token}` | `STRING` | Одноразовий токен підтвердження телефону → `user_guid`; видаляється при `/start` (`GETDEL`) | `5 хв` |
| `tg_chat:{chat_id}` | `STRING` | Чат Telegram, від якого очікується контакт → `user_guid`; видаляється після успіху чи остаточної відмови | `5 хв` |
| `ratelimit:tg_link:{user_guid}` | `STRING` | Лічильник виданих посилань (не більше 5 у вікні) | `10 хв` |
| `ratelimit:profile_update:{user_guid}` | `STRING` | Лічильник `PATCH /me/profile` (не більше 10 у вікні) | `10 хв` |
| `ratelimit:data_export:{user_guid}` | `STRING` | Лічильник `GET /me/export` (не більше 5 у вікні) | `10 хв` |
| `ratelimit:geo_reverse:{user_guid}` | `STRING` | Лічильник `GET /geo/reverse` (не більше 30 у вікні) | `10 хв` |
| `ratelimit:geo_upstream` | `STRING` | Спільний лічильник запитів до зовнішнього геокодера (не більше 1 у вікні, ADR_014) | `1 сек` |
| `queue:payment_retries` | `LIST` | Черга повторних викликів платіжного шлюзу при тимчасових мережевих збоях | Без TTL (до успіху або вичерпання 9 повторів (~23 год)) |

### S3 / LocalStack (Об'єктне сховище)

* **Шаблон ключа об'єкта:** `reports/{order_id}/{uuid}.jpg`
* Термін дії посилання – `5 хвилин`, максимальний розмір файлу – `5 МБ`, дозволені типи – `image/jpeg`, `image/webp`.
* Автоматичне видалення всіх об'єктів із префіксом `reports/` через `14 днів` після створення.
* **Доказ на час спору:** `disputes/{order_id}/{uuid}.jpg` – копія фотозвіту, створена до відкриття спору; lifecycle-правило її не охоплює. Після вердикту копія повертається в `reports/` (14 днів відраховуються від закриття) і видаляється з `disputes/`.