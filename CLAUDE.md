# Інструкції для ШІ-розробника (Проєкт «Сусід-помічник»)

## 1. Spec-Driven Development

Усі архітектурні рішення, контракти та вимоги зафіксовані в директорії `spec/`, тому перед написанням або зміною будь-якого модуля обов'язково звіряйся з відповідними документами:

* У файлах `spec/fr.md` та `spec/nfr.md` описані функціональні ролі, матриця доступів і нефункціональні обмеження (затримки, SLA, RPO=0).
* У документах `spec/architecture-c4.md` та `spec/adr/ADR_001`–`ADR_014` визначені межі контейнерів і зафіксовані ключові технологічні рішення.
* У `spec/data-model.md` міститься DDL-схема PostgreSQL, правила шифрування PII, ключі Redis та шаблони ключів S3.
* У файлах `spec/processes/order-fsm.md`, `payment-saga.md` та `photo-offline-sync.md` описані життєвий цикл замовлення, платіжна сага та офлайн-черга синхронізації.
* У `spec/api-v1.md` зафіксовані точні контракти REST API (`/api/v1`) та подій WebSocket (`/ws/v1`).

Ніколи не вигадуй нові статуси, таблиці чи ендпоінти в коді; якщо бізнес-логіка потребує змін, спочатку запропонуй оновити відповідний файл у `spec/` (або створити новий ADR), і лише після підтвердження змінюй код.

---

## 2. Modular Monolith + Layered Architecture

Бекенд реалізується як **модульний моноліт на Node.js** (згідно з `ADR_001`) із чітким розділенням шарів: доменна логіка та сценарії використання розташовані зверху і не залежать від фреймворків чи драйверів БД, а інфраструктурні адаптери винесені на нижній рівень.

```text
src/
├── config/                 # Валідація змінних середовища (.env)
├── shared/
│   ├── crypto/             # Шифрування AES-256-GCM та хешування SHA-256
│   ├── database/           # Пул підключень PostgreSQL, транзакції, міграції
│   ├── redis/              # Клієнт ioredis, геоіндекс, черги
│   ├── s3/                 # Клієнт @aws-sdk/client-s3 (Presigned URL, HeadObject)
│   └── errors/             # Типізовані доменні помилки під формат api-v1.md
├── modules/
│   ├── auth/               # Google OAuth 2.0, управління сесіями в Redis
│   ├── users/              # Профілі users, ізольований PII-контур, GDPR-видалення
│   ├── orders/             # Доменна модель замовлення, FSM, геострічка 2 км
│   ├── payments/           # Оркестратор Payment Saga та адаптер платіжного шлюзу
│   ├── disputes/           # Відкриття та арбітраж спорів модератором
│   ├── realtime/           # WebSocket-сервер (/ws/v1) та розсилка подій
│   └── geo/                # Зворотне геокодування (ADR_014)
└── workers/                # Фонові воркери (SearchTimeout, AutoConfirm, StaleExecutor, PaymentRetry)
```

Заборонено викликати SQL-запити (`pg`) або команди `redis` напряму з HTTP-контролерів чи WebSocket-обробників — уся робота зі сховищами має відбуватися через шар репозиторіїв (`Repository`).

---

## 3. PII та GDPR (`ADR_007`, `ADR_008`, `ADR_009`)

1. Жодне ім'я, телефон, Google ID чи точна адреса не можуть потрапити в таблиці `users`, `orders`, `saga_steps`, `disputes` або `audit_logs`, оскільки всі зв'язки будуються виключно через анонімний `user_guid`.
2. Поля `full_name_enc`, `phone_enc`, `home_address_enc` у таблиці `pii_profiles` та `exact_address_enc` у таблиці `order_pii` повинні шифруватися алгоритмом **AES-256-GCM** на рівні застосунку (ключ `PII_ENCRYPTION_KEY`) перед записом у PostgreSQL, а для пошуку акаунта використовується хеш `SHA-256(google_sub + GOOGLE_SUB_HASH_PEPPER)`.
3. Розшифровувати `order_pii.exact_address_enc` та `pii_profiles.phone_enc` замовника дозволено виключно тоді, коли запит робить призначений `orders.executor_guid`, а замовлення перебуває у статусі `ACCEPTED`, `IN_PROGRESS` або `PENDING_CONFIRMATION`. Винятки (`ADR_007`): власник отримує власні дані (`GET /me`, `GET /me/export`); модератор, який не є учасником замовлення, бачить контакти сторін та адресу лише у статусі `DISPUTED` із записом в `audit_logs`. Модератор не може виносити вердикт у власному спорі.
4. При переході замовлення в статус `COMPLETED` або `CANCELLED` необхідно обов'язково обнуляти `order_pii.exact_address_enc = NULL` та проставляти `wiped_at = NOW()`, а при виклику `DELETE /api/v1/me` — видаляти запис із `pii_profiles`, затирати всі `order_pii` користувача та встановлювати `users.is_anonymized = TRUE`.
5. Унікальність номера телефону забезпечується колонкою `pii_profiles.phone_hash` = `HMAC-SHA256(phone, PHONE_HASH_PEPPER)` (окремий секрет, не `GOOGLE_SUB_HASH_PEPPER`). Унікальним є лише підтверджений номер (`phone_verified = TRUE`). Відкритий номер ніколи не порівнюється й не логується.

---

## 4. FSM & Payment Saga

1. Усі грошові суми (`reward_amount`, `amount`) повинні зберігатися та передаватися в API виключно як цілі числа (`INTEGER`) у копійках, використання `FLOAT` суворо заборонено.
2. Зміна статусу замовлення завжди має перевіряти попередній стан на рівні SQL-запиту (наприклад, `UPDATE orders SET status = 'ACCEPTED', executor_guid = $1 WHERE id = $2 AND status = 'SEARCHING'`), щоб виключити стан гонитви (race condition) при одночасному бронюванні двома виконавцями, а кожен перехід обов'язково фіксується в `audit_logs`.
3. Перед кожним мережевим запитом до платіжного шлюзу (`HOLD`, `CAPTURE`, `PAYOUT`, `REFUND`) у межах локальної транзакції створюється запис у `saga_steps` зі статусом `PENDING` і детермінованим `idempotency_key` (`{order_id}:{step_type}`), а у разі мережевого збою під час `PAYOUT` або `REFUND` задача ставиться в чергу Redis (`LPUSH queue:payment_retries`) для асинхронної довідправки воркером `PaymentRetryWorker`.
4. Усі мутуючі ендпоінти (`POST`, `PUT`, `PATCH`, `DELETE`), які підтримують повтори з офлайн-черги PWA (`IndexedDB`), повинні перевіряти заголовок `Idempotency-Key` і повертати збережену відповідь при дублікаті.

---

## 5. Redis та S3

* Для роботи з Redis дозволено використовувати виключно ключі, визначені в `spec/data-model.md` (`geo:executors`, `executor:online:{user_guid}` з TTL `30 сек`, `session:{token_hash}` з TTL `7 днів`, `queue:payment_retries`, `tg_verify:{token}` та `tg_chat:{chat_id}` з TTL `5 хв`, `ratelimit:tg_link:{user_guid}`, `ratelimit:profile_update:{user_guid}`, `ratelimit:data_export:{user_guid}` з TTL `10 хв`, `ratelimit:geo_reverse:{user_guid}` з TTL `10 хв`, `ratelimit:geo_upstream` з TTL `1 сек`).
* Завантаження фотозвітів у S3 або LocalStack відбувається лише з клієнта через Presigned URL (`TTL 5 хв`, шаблон `reports/{order_id}/{uuid}.jpg`), а перед переведенням замовлення у `PENDING_CONFIRMATION` бекенд зобов'язаний виконати `HeadObject` і перевірити існування файлу та його розмір (не більше `5 МБ`).

---

## 6. Стандарти коду та тестування

* Усі відповіді з помилками необхідно формувати за єдиним контрактом із `spec/api-v1.md`: `{ "error": { "code": "...", "message": "...", "details": {} } }`.
* На кожен доменний перехід FSM та сценарій Payment Saga (успіх, відмова `HOLD`, тайм-аути 15 хв / 2 год, компенсація `REFUND`, арбітраж спору) потрібно обов'язково писати автоматичні тести.