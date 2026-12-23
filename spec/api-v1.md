# Специфікація API та мережевих протоколів — Сервіс «Сусід-помічник» (MVP)

## 1. Загальні правила взаємодії

* Усі запити виконуються поверх `HTTPS` (TLS 1.3) із форматом серіалізації `application/json`.
* Базовий префікс REST API: `/api/v1`
* Заголовок `Authorization: Bearer <session_token>`. Бекенд перевіряє SHA-256 хеш токена у Redis (`session:{token_hash}`, TTL 7 днів).
* Обов'язковий HTTP-заголовок (формат `UUIDv4`) для всіх запитів, що змінюють стан замовлення, запускають фінансові кроки або можуть відправлятися з офлайн-черги PWA (`IndexedDB`). При повторному запиті з тим самим ключем сервер повертає кешований результат без дублювання операції. Відповіді зберігаються в `idempotency_keys` (ADR_010); той самий ключ з іншими параметрами повертає `400 VALIDATION_ERROR`.
* Грошові суми передаються виключно у вигляді цілих чисел у копійках (наприклад, `25000` = 250.00 грн).

### Стандартний формат помилок

```json
{
  "error": {
    "code": "ORDER_ALREADY_TAKEN",
    "message": "Це доручення вже прийняв інший виконавець",
    "details": {}
  }
}
```

| HTTP-код | Код помилки | Опис ситуації |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR` | Некоректний формат полів або відсутній заголовок `Idempotency-Key` |
| `401` | `UNAUTHORIZED` | Відсутній, невалідний або прострочений `session_token` |
| `402` | `PAYMENT_HOLD_FAILED` | Платіжний шлюз відхилив блокування коштів на картці замовника |
| `403` | `FORBIDDEN` | Недостатньо прав або спроба доступу до чужих PII |
| `403` | `PHONE_NOT_VERIFIED` | Спроба створити замовлення без підтвердженого номера телефону |
| `404` | `NOT_FOUND` | Замовлення або профіль не знайдено |
| `409` | `INVALID_STATE_TRANSITION` | Недозволений перехід стану замовлення (FSM) або конфлікт бронювання |
| `409` | `ORDER_ALREADY_TAKEN` | Доручення вже прийняв інший виконавець |
| `409` | `PHONE_ALREADY_USED` | Номер телефону вже підтверджено іншим акаунтом |
| `409` | `ACTIVE_DISPUTE_EXISTS` | Видалення акаунта, поки користувач є учасником відкритого спору |
| `422` | `EXECUTOR_NOT_VERIFIED` | Спроба вийти на лінію без підтвердженого номера телефону |
| `429` | `RATE_LIMITED` | Перевищено ліміт запитів; `details.retry_after` – секунди до повтору |

---

## 2. REST API Ендпоінти

### 2.1. Автентифікація та профіль (`Auth & Profile`)

#### `POST /api/v1/auth/google`
Вхід або реєстрація через Google OAuth 2.0. Створює записи в `users` та `pii_profiles` при першому вході.
* **Запит:**
  ```json
  {
    "id_token": "eyJhbGciOiJSUzI1NiIs..."
  }
  ```
* **Відповідь (`200 OK`):**
  ```json
  {
    "session_token": "sec_9f86d081884c7d65...",
    "expires_in": 604800,
    "user": {
      "user_guid": "550e8400-e29b-41d4-a716-446655440000",
      "can_execute": false,
      "is_moderator": false
    }
  }
  ```

#### `POST /api/v1/auth/logout`
Завершує поточну сесію та видаляє ключ `session:{token_hash}` із Redis.
* **Відповідь:** `204 No Content`

#### `GET /api/v1/me`
Повертає профіль поточного користувача разом із розшифрованими власними персональними даними.
* **Відповідь (`200 OK`):**
  ```json
  {
    "user_guid": "550e8400-e29b-41d4-a716-446655440000",
    "full_name": "Олена Коваленко",
    "phone": "+380671234567",
    "phone_verified": true,
    "home_address": "м. Київ, вул. Політехнічна, 14",
    "can_execute": true,
    "is_moderator": false
  }
  ```

#### `GET /api/v1/me/export`
Експорт власних персональних даних (GDPR, `nfr.md` §9). Ліміт – `5` запитів за `10 хв` на користувача, далі `429 RATE_LIMITED`. Кожен експорт фіксується в `audit_logs` (`PERSONAL_DATA_EXPORTED`, `order_id = NULL`). Заголовок `Cache-Control: no-store`.
* Дані іншої сторони (імена, телефони, адреси, `user_guid`) не включаються. Для замовлень, де користувач виконавець, немає також `description`, координат і адреси, а з платіжних кроків є лише `PAYOUT`.
* `exact_address` = `null` після затирання. Замовлення – від найстаріших, без обмеження кількості.
* `disputes` – спори замовлень користувача в обох ролях, без `user_guid` сторін і модератора. `reason` – вільний текст автора спору, тому іншій стороні повертається `null`.
* **Відповідь (`200 OK`):**
  ```json
  {
    "exported_at": "2026-12-05T10:00:00.000Z",
    "profile": {
      "user_guid": "550e8400-e29b-41d4-a716-446655440000",
      "full_name": "Олена Коваленко",
      "phone": "+380671234567",
      "phone_verified": true,
      "home_address": "м. Київ, вул. Політехнічна, 14",
      "can_execute": true,
      "is_moderator": false,
      "registered_at": "2026-11-01T08:00:00.000Z"
    },
    "orders_as_customer": [
      {
        "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        "category": "DELIVERY",
        "description": "Купити 2 пляшки води та хліб",
        "reward_amount": 15000,
        "status": "SEARCHING",
        "approx_lat": 50.451,
        "approx_lng": 30.521,
        "exact_address": "вул. Політехнічна, 14, під'їзд 2, кв. 48",
        "created_at": "2026-12-05T09:50:00.000Z",
        "closed_at": null,
        "payment_steps": [
          { "step_type": "HOLD", "status": "SUCCEEDED", "amount": 15000, "created_at": "2026-12-05T09:50:00.000Z" }
        ]
      }
    ],
    "orders_as_executor": [
      {
        "id": "b2c3d4e5-f6a7-8901-bcde-f12345678901",
        "category": "PET_WALKING",
        "reward_amount": 20000,
        "status": "COMPLETED",
        "created_at": "2026-12-01T09:00:00.000Z",
        "closed_at": "2026-12-01T11:00:00.000Z",
        "payment_steps": [
          { "step_type": "PAYOUT", "status": "SUCCEEDED", "amount": 20000, "created_at": "2026-12-01T11:00:00.000Z" }
        ]
      }
    ],
    "disputes": [
      {
        "dispute_id": "d1e2f3a4-b5c6-7890-1234-567890abcdef",
        "order_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        "reason": "На фото інший товар, замовлення не виконано",
        "resolution": "REFUND_CUSTOMER",
        "created_at": "2026-12-05T11:30:00.000Z",
        "resolved_at": "2026-12-05T14:00:00.000Z"
      }
    ]
  }
  ```

#### `PATCH /api/v1/me/profile`
Оновлює персональні дані (шифруються AES-256 перед записом у `pii_profiles`). Зміна `phone` скидає `phone_verified` та `can_execute`. Підтвердити номер можна лише через Telegram-бот (див. нижче); після цього `can_execute = true`.
Якщо новий номер уже підтверджено іншим акаунтом (порівняння за `phone_hash`), повертає `409 PHONE_ALREADY_USED`. Якщо конфлікт виявляється вже на кроці верифікації, вебхук Telegram відповідає `200` (у mock-режимі `result: "PHONE_ALREADY_USED"`), а користувач отримує повідомлення в боті.
Ліміт – `10` запитів за `10 хв` на користувача (рахуються всі запити, що пройшли валідацію, зокрема успішні та `409`), далі `429 RATE_LIMITED` із `details.retry_after` без звернення до даних. Це захист від перебору номерів (ADR_009).
* **Запит:**
  ```json
  {
    "full_name": "Олена Коваленко",
    "phone": "+380671234567",
    "home_address": "м. Київ, вул. Політехнічна, 14"
  }
  ```
* **Відповідь:** `200 OK` (оновлений об'єкт профілю).

#### `POST /api/v1/me/phone/telegram-link`
Видає одноразове посилання на Telegram-бот для підтвердження номера (ADR_009). Тіла запиту та `Idempotency-Key` немає. Ліміт – `5` запитів за `10 хв` на користувача, далі `429 RATE_LIMITED`.
* **Відповідь (`200 OK`):**
  ```json
  {
    "bot_url": "https://t.me/neighbor_helper_bot?start=Qm9nU2VjcmV0VG9rZW4xMjM0NTY3ODkwYWJj",
    "token": "Qm9nU2VjcmV0VG9rZW4xMjM0NTY3ODkwYWJj",
    "expires_in": 300,
    "mock": false
  }
  ```

* `mock = true` лише при `TELEGRAM_BOT_MODE=mock`: справжнього бота немає, і клієнт не пропонує перехід за `bot_url`.

#### `POST /api/v1/webhooks/telegram`
Приймає оновлення Telegram Bot API. Маршрут існує лише при `TELEGRAM_BOT_MODE=mock` або `webhook`; у `polling` – `404` (ті самі оновлення сервер забирає через `getUpdates`). Автентифікації сесією немає. Якщо задано `TELEGRAM_WEBHOOK_SECRET`, заголовок `X-Telegram-Bot-Api-Secret-Token` має збігатися, інакше `401 UNAUTHORIZED`. Секрет обов'язковий при `TELEGRAM_BOT_MODE=webhook`, а в `production` також при `mock`.

* **Крок 1 – `/start <token>`** (токен одноразовий; бот відповідає клавіатурою з `request_contact: true`):
  ```json
  {
    "update_id": 1,
    "message": {
      "message_id": 1,
      "chat": { "id": 123456789, "type": "private" },
      "from": { "id": 123456789 },
      "text": "/start Qm9nU2VjcmV0VG9rZW4xMjM0NTY3ODkwYWJj"
    }
  }
  ```
* **Крок 2 – контакт** (приймається лише при `contact.user_id === from.id`; протягом 5 хв після кроку 1):
  ```json
  {
    "update_id": 2,
    "message": {
      "message_id": 2,
      "chat": { "id": 123456789, "type": "private" },
      "from": { "id": 123456789 },
      "contact": { "phone_number": "380671234567", "user_id": 123456789 }
    }
  }
  ```
* **Відповідь:** `200 OK` `{ "ok": true }`, зокрема для відхилених і непідтримуваних оновлень (щоб Telegram їх не повторював). Тимчасовий збій сховища – `500`, оновлення можна надіслати повторно.
* **Режим `TELEGRAM_BOT_MODE=mock`:** запити до `api.telegram.org` не виконуються, а відповідь містить поле `result`, тож повний цикл перевіряється без бота: `{ "ok": true, "result": "VERIFIED" }`.

| `result` | Значення |
| :--- | :--- |
| `CONTACT_REQUESTED` | Токен прийнято, бот просить контакт |
| `VERIFIED` | Номер підтверджено, `can_execute = true` |
| `INVALID_TOKEN` | Токен невідомий, прострочений або вже використаний |
| `FOREIGN_CONTACT` | Надіслано чужий контакт (`user_id` не збігається або відсутній) |
| `NO_PENDING_VERIFICATION` | Контакт без чинного кроку `/start` |
| `INVALID_PHONE` | Номер не приводиться до E.164 |
| `PHONE_ALREADY_USED` | Номер уже підтверджено іншим акаунтом; БД без змін |
| `ACCOUNT_UNAVAILABLE` | Акаунт видалено |
| `IGNORED` | Оновлення не обробляється (не приватний чат, інший тип чи текст) |

#### `DELETE /api/v1/me`
Видаляє рядок із `pii_profiles`, затирає `order_pii` для всіх замовлень користувача, замінює `disputes.reason` на `[REDACTED]` (спори, де користувач замовник або виконавець) та позначає `users.is_anonymized = true`. Із Redis видаляються геопозиція (`geo:executors`, `executor:online:{user_guid}`) та поточна сесія.
* **Обмеження:** поки користувач є замовником або виконавцем хоча б одного відкритого спору (замовлення в `DISPUTED`), видалення відхиляється з `409 ACTIVE_DISPUTE_EXISTS`, і жодні дані не змінюються. Це виняток із права на видалення за GDPR ст. 17(3)(e) (встановлення, здійснення або захист правових вимог), що діє лише до вердикту модератора. Після `resolve` той самий запит виконується штатно.
* **Відповідь:** `204 No Content`

---

### 2.2. Геопошук та активність виконавця (`Executor Presence`)

#### `PUT /api/v1/executor/status`
Перемикання режиму роботи виконавця (`ONLINE` / `OFFLINE`). Вимагає `can_execute = true`.
* **Запит:**
  ```json
  {
    "status": "ONLINE",
    "lat": 50.4501,
    "lng": 30.5234
  }
  ```
* **Відповідь (`200 OK`):** `{ "status": "ONLINE", "ttl_seconds": 30 }`

#### `POST /api/v1/executor/location`
HTTP-фолбек для оновлення GPS-координат (основний канал — WebSocket `PING_LOCATION`). Виконує `GEOADD geo:executors` та оновлює TTL ключа `executor:online:{user_guid}` на `30 сек`. На відміну від `PING_LOCATION`, повертає на лінію й того, чий TTL уже сплив.
* **Запит:** `{ "lat": 50.4505, "lng": 30.5240 }`
* **Відповідь:** `204 No Content`

#### `GET /api/v1/orders/nearby`
Пошук вільних доручень (`status = SEARCHING`) у радіусі 2 км від поточних координат виконавця. Повертає лише округлені координати без точної адреси та телефону замовника.
* **Query-параметри:** `?lat=50.4501&lng=30.5234&radius=2000`
* **Відповідь (`200 OK`):**
  ```json
  {
    "items": [
      {
        "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        "category": "PET_WALKING",
        "description": "Вигуляти коргі 30 хвилин у парку КПІ",
        "reward_amount": 20000,
        "distance_meters": 450,
        "approx_lat": 50.4510,
        "approx_lng": 30.5210,
        "search_expires_at": "2026-12-02T01:15:00Z"
      }
    ]
  }
  ```

---

### 2.3. Геокодування (`Geo`)

#### `GET /api/v1/geo/reverse`
Повертає адресу для точки, яку замовник обрав на мапі (ADR_014). Потрібна сесія. Нічого не зберігається, не кешується й не логується; координати в логах маскуються.
* **Query-параметри:** `?lat=50.4501&lng=30.5234`
* **Відповідь (`200 OK`):**
  ```json
  { "address": "вулиця Хрещатик, 22, Київ" }
  ```
* `address` – не довше 255 символів. `null`, якщо адресу не знайдено, провайдер не відповів за 1 с чи повернув помилку, вичерпано спільний ліміт запитів до провайдера (1 запит/с) або геокодер вимкнено (`GEOCODER_URL` порожній). Клієнт у такому разі лишає поле для ручного введення.
* **Помилки:** `400 VALIDATION_ERROR` (некоректні координати); `429 RATE_LIMITED` – понад `30` запитів за `10 хв` на користувача, `details.retry_after`.

---

### 2.4. Життєвий цикл замовлення (`Orders`)

#### `POST /api/v1/orders`
Створює доручення та ініціює крок платіжної саги `HOLD`.
* **Умова:** телефон замовника підтверджено (`phone_verified = true`, ADR_009), інакше `403 PHONE_NOT_VERIFIED`: замовлення, `saga_steps` і звернення до шлюзу не створюються, а відповідь не зберігається під `Idempotency-Key`, тож після підтвердження той самий ключ спрацює. Повтор уже створеного замовлення повертає збережену відповідь, навіть якщо телефон згодом змінено.
* **Заголовки:** `Idempotency-Key: <uuid>`
* **Запит:**
  ```json
  {
    "category": "DELIVERY",
    "description": "Купити 2 пляшки води та хліб у найближчому магазині",
    "reward_amount": 15000,
    "exact_address": "вул. Політехнічна, 14, під'їзд 2, кв. 48",
    "approx_lat": 50.4510,
    "approx_lng": 30.5210
  }
  ```
* **Відповідь (`201 Created`), холд підтверджено синхронно** (`mock` + `PAYMENT_MOCK_HOLD=sync`):
  ```json
  {
    "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "status": "SEARCHING",
    "reward_amount": 15000,
    "search_expires_at": "2026-12-02T01:15:00Z",
    "created_at": "2026-12-02T01:00:00Z"
  }
  ```
* **Відповідь (`201 Created`), холд чекає на оплату** (`sandbox`, `production`, `mock` + `async`; ADR_013):
  ```json
  {
    "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "status": "PENDING_PAYMENT",
    "reward_amount": 15000,
    "search_expires_at": null,
    "created_at": "2026-12-02T01:00:00Z",
    "payment": { "checkout_url": "https://checkout.stripe.com/c/pay/cs_test_...", "mock": false }
  }
  ```
  Клієнт перенаправляє замовника на `checkout_url`; у `mock` він `null`, а `mock = true`. Статус `SEARCHING` настає за вебхуком шлюзу (подія `ORDER_STATUS_CHANGED`). Без оплати за `30 хв` замовлення переходить у `CANCELLED`. Відмова шлюзу під час створення сесії – `402 PAYMENT_HOLD_FAILED`. Повтор із тим самим `Idempotency-Key` повертає ту саму збережену відповідь, тож актуальний статус читається через `GET /orders/{id}`.

#### `GET /api/v1/orders`
Повертає список замовлень, у яких користувач є замовником або виконавцем. Кожен елемент – об'єкт замовлення (див. нижче) без `private_details`, `photo_url` і `dispute_id`.
* **Query-параметри:** `?role=customer|executor&status=active|history`
* **Відповідь (`200 OK`):** `{ "items": [ ... ] }`

#### `GET /api/v1/orders/{id}`
Детальна картка замовлення. Поле `private_details` (`exact_address`, `customer_phone`) розшифровується і передається лише призначеному виконавцю, коли замовлення перебуває у станах `ACCEPTED`, `IN_PROGRESS` або `PENDING_CONFIRMATION`.

Поле `dispute_id` (`string | null`) – ідентифікатор відкритого або вже вирішеного спору цього замовлення (спір на замовлення щонайбільше один); `null`, якщо спору не було. Є лише у відповіді `GET /orders/{id}` обом учасникам; сама картка спору читається через `GET /disputes/{id}`.

Поле `payment` (`{ "checkout_url": string | null, "mock": boolean }`) є **лише** у відповіді замовнику, поки замовлення в `PENDING_PAYMENT`. `checkout_url = null`, якщо сесія вже недоступна або шлюз не відповів.

Поля `approx_lat`, `approx_lng` – координати точки замовлення, округлені до 3 знаків (~100 м), ті самі, що й у `GET /orders/nearby`. Вони входять в об'єкт замовлення (також у відповіді `accept` та елементи списку) і доступні лише учасникам замовлення. Повтор запиту з `Idempotency-Key`, збереженого до появи цих полів, повертає відповідь без них.
* **Відповідь (`200 OK`):**
  ```json
  {
    "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "customer_guid": "550e8400-e29b-41d4-a716-446655440000",
    "executor_guid": "99887766-5544-3322-1100-ffeeddccbbaa",
    "category": "DELIVERY",
    "description": "Купити 2 пляшки води та хліб у найближчому магазині",
    "reward_amount": 15000,
    "status": "ACCEPTED",
    "approx_lat": 50.451,
    "approx_lng": 30.521,
    "photo_url": null,
    "dispute_id": null,
    "private_details": {
      "exact_address": "вул. Політехнічна, 14, під'їзд 2, кв. 48",
      "customer_phone": "+380671234567"
    },
    "confirm_deadline_at": null
  }
  ```

#### `POST /api/v1/orders/{id}/accept`
Атомарне прийняття замовлення виконавцем (`SEARCHING` → `ACCEPTED`).
* **Заголовки:** `Idempotency-Key: <uuid>`
* **Відповідь (`200 OK`):** об'єкт замовлення з розкритими `private_details`.

#### `POST /api/v1/orders/{id}/start`
Підтвердження прибуття та початку виконання (`ACCEPTED` → `IN_PROGRESS`).
* **Заголовки:** `Idempotency-Key: <uuid>`
* **Відповідь (`200 OK`):** `{ "id": "...", "status": "IN_PROGRESS" }`

#### `POST /api/v1/orders/{id}/upload-url`
Генерує тимчасове посилання для прямого завантаження фотозвіту в S3/LocalStack (діє `300 сек`, ліміт `5 МБ`).
* **Запит:** `{ "content_type": "image/jpeg" }`
* **Відповідь (`200 OK`):**
  ```json
  {
    "upload_url": "[https://s3.example.com/bucket/reports/a1b2c3d4/f9e8d7c6.jpg?X-Amz-Signature=](https://s3.example.com/bucket/reports/a1b2c3d4/f9e8d7c6.jpg?X-Amz-Signature=)...",
    "s3_key": "reports/a1b2c3d4-e5f6-7890-abcd-ef1234567890/f9e8d7c6.jpg",
    "expires_in": 300
  }
  ```

#### `POST /api/v1/orders/{id}/complete`
Фіксує завантажений фотозвіт після перевірки `HeadObject` у S3 та переводить замовлення у `PENDING_CONFIRMATION` (таймер автопідтвердження `+2 год`). Підтримує повторну відправку з офлайн-черги PWA (`IndexedDB`).
* **Заголовки:** `Idempotency-Key: <uuid>`
* **Запит:** `{ "s3_key": "reports/a1b2c3d4-e5f6-7890-abcd-ef1234567890/f9e8d7c6.jpg" }`
* **Відповідь (`200 OK`):**
  ```json
  {
    "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "status": "PENDING_CONFIRMATION",
    "confirm_deadline_at": "2026-12-02T03:20:00Z"
  }
  ```

#### `POST /api/v1/orders/{id}/confirm`
Підтвердження виконання замовником (`PENDING_CONFIRMATION` → `COMPLETED`). Запускає кроки саги `CAPTURE` → `PAYOUT` та очищує `order_pii`.
* **Заголовки:** `Idempotency-Key: <uuid>`
* **Відповідь (`200 OK`):** `{ "id": "...", "status": "COMPLETED" }`

#### `POST /api/v1/orders/{id}/cancel`
Скасування доручення до початку робіт (`SEARCHING` або `ACCEPTED` → `CANCELLED`). Запускає компенсуючий крок саги `REFUND` та очищує `order_pii`.
* **Заголовки:** `Idempotency-Key: <uuid>`
* **Відповідь (`200 OK`):** `{ "id": "...", "status": "CANCELLED" }`

#### `POST /api/v1/orders/{id}/mock-payment`
Імітація сторінки оплати. Маршрут існує **лише** при `PAYMENT_GATEWAY_MODE=mock` поза `production`. Доступний замовнику цього замовлення (інакше `403`). Формує підписану подію шлюзу й обробляє її тим самим шляхом, що й вебхук.
* **Запит:** `{ "outcome": "succeeded" }` або `{ "outcome": "failed" }`
* **Відповідь (`200 OK`):** `{ "id": "...", "status": "SEARCHING" }` (або `CANCELLED`)
* `409 INVALID_STATE_TRANSITION`, якщо замовлення вже не в `PENDING_PAYMENT`.

#### `POST /api/v1/webhooks/payments`
Події платіжного шлюзу (ADR_013). Сесії немає; джерело підтверджується заголовком `Stripe-Signature: t=<unix>,v1=<hex>`, де `v1 = HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<сире тіло>")`, допуск `t` ±5 хв. Невірний, прострочений або відсутній підпис – `401 UNAUTHORIZED`.
* **Запит** (формат Event Stripe, використовуються лише ці поля):
  ```json
  {
    "id": "evt_1Q...",
    "type": "payment_intent.amount_capturable_updated",
    "livemode": false,
    "data": {
      "object": {
        "id": "pi_3Q...",
        "amount": 15000,
        "currency": "uah",
        "metadata": { "order_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890" }
      }
    }
  }
  ```
* **Типи:** `payment_intent.amount_capturable_updated`, `checkout.session.expired`, `payment_intent.succeeded`, `payment_intent.canceled`, `charge.refunded`, `refund.failed`.
* **Відповідь (`200 OK`):** `{ "received": true }`, зокрема для дублікатів і непідтримуваних подій. У `mock`-режимі додається `result`: `PROCESSED`, `DUPLICATE` або `IGNORED`.
* Тимчасовий збій – `500`, шлюз повторює доставку.

---

### 2.5. Спірні ситуації та модерація (`Disputes`)

#### `POST /api/v1/orders/{id}/dispute`
Відкриття спору замовником протягом 2 годин після отримання фотозвіту (`PENDING_CONFIRMATION` → `DISPUTED`). Заморожує виплату. Перед відкриттям фотозвіт копіюється в `disputes/`; якщо копіювання не вдалося, спір не відкривається (`500`, запит можна повторити).
* **Заголовки:** `Idempotency-Key: <uuid>`
* **Запит:** `{ "reason": "На фото інший товар, замовлення не виконано" }`
* **Відповідь (`201 Created`):**
  ```json
  {
    "dispute_id": "d1e2f3a4-b5c6-7890-1234-567890abcdef",
    "order_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "status": "DISPUTED"
  }
  ```

#### `GET /api/v1/disputes/{id}`
Картка спору для замовника, призначеного виконавця або модератора (`is_moderator = true`). Заголовок `Cache-Control: no-store`.
Замовник і виконавець бачать власний спір як під час розгляду, так і після вердикту: статус замовлення, причину (`reason`, обом сторонам), рішення (`resolution`), часові мітки, фотозвіт та анонімні `opened_by_guid` і `moderator_guid`. Імена, телефони й адреса їм не повертаються. (На відміну від `GET /me/export`, де `reason` отримує лише автор спору.)
Поле `participant_contacts` є **лише** тоді, коли запит робить модератор, який не є замовником чи виконавцем цього замовлення, а замовлення перебуває в `DISPUTED` (FR-6.3). В інших випадках ключа у відповіді немає. Значення `null` – даних немає (наприклад, акаунт видалено). Кожен такий перегляд фіксується в `audit_logs` (`DISPUTE_CONTACTS_VIEWED`).
Поле `status_history` отримує лише модератор (також після вердикту): записи `audit_logs` замовлення з `action` = `ORDER_CREATED` або `ORDER_STATUS_CHANGED`, від найстаріших. У `metadata` лише `from`, `to`, `dispute_id`, `resolution`; `actor_guid` не повертається.
```json
"status_history": [
  { "action": "ORDER_CREATED", "created_at": "2026-12-02T01:00:00.000Z", "metadata": { "to": "PENDING_PAYMENT" } },
  { "action": "ORDER_STATUS_CHANGED", "created_at": "2026-12-02T01:00:01.000Z", "metadata": { "from": "PENDING_PAYMENT", "to": "SEARCHING" } }
]
```
```json
"participant_contacts": {
  "customer": { "full_name": "Олена Коваленко", "phone": "+380671234567" },
  "executor": { "full_name": "Петро Шевченко", "phone": "+380931112233" },
  "exact_address": "вул. Політехнічна, 14, під'їзд 2, кв. 48"
}
```
* **Відповідь (`200 OK`):**
  ```json
  {
    "dispute_id": "d1e2f3a4-b5c6-7890-1234-567890abcdef",
    "order_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "order_status": "DISPUTED",
    "opened_by_guid": "550e8400-e29b-41d4-a716-446655440000",
    "moderator_guid": null,
    "reason": "На фото інший товар, замовлення не виконано",
    "resolution": null,
    "created_at": "2026-12-02T01:30:00Z",
    "resolved_at": null,
    "photo_url": "https://s3.example.com/..."
  }
  ```

#### `GET /api/v1/admin/disputes`
Список відкритих спорів для модератора (`is_moderator = true`), включаючи тимчасове посилання на перегляд фотозвіту з S3. Контактів учасників список не містить. Найстаріші — першими, не більше 100.
* **Відповідь (`200 OK`):**
  ```json
  {
    "items": [
      {
        "dispute_id": "d1e2f3a4-b5c6-7890-1234-567890abcdef",
        "order_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        "customer_guid": "550e8400-e29b-41d4-a716-446655440000",
        "executor_guid": "99887766-5544-3322-1100-ffeeddccbbaa",
        "category": "DELIVERY",
        "description": "Купити 2 пляшки води та хліб у найближчому магазині",
        "reward_amount": 15000,
        "reason": "На фото інший товар, замовлення не виконано",
        "created_at": "2026-12-02T01:30:00Z",
        "photo_url": "https://s3.example.com/..."
      }
    ]
  }
  ```

#### `POST /api/v1/admin/disputes/{id}/resolve`
Фінальне рішення модератора щодо спірного замовлення. Модератор, який сам є замовником або виконавцем цього замовлення, отримує `403 FORBIDDEN` без жодних змін (конфлікт інтересів).
* **Заголовки:** `Idempotency-Key: <uuid>`
* **Запит:**
  ```json
  {
    "resolution": "REFUND_CUSTOMER"
  }
  ```
  *(Дозволені значення `resolution`: `PAYOUT_EXECUTOR` або `REFUND_CUSTOMER`)*
* **Відповідь (`200 OK`):** `{ "dispute_id": "...", "order_status": "CANCELLED", "resolution": "REFUND_CUSTOMER" }`

---

## 3. WebSocket Протокол (`/ws/v1`)

Використовується для двосторонньої взаємодії в реальному часі без зайвого навантаження на HTTP-хендшейки.

* **URL підключення:** `wss://<domain>/ws/v1?token=<session_token>`
* Без чинної сесії з'єднання відхиляється ще на етапі handshake (`401 UNAUTHORIZED`). Значення `token` не пишеться в логи. `logout` і `DELETE /me` закривають відповідні з'єднання (код `1008`).
* **Формат повідомлень:** JSON-об'єкт вигляду `{ "type": "<EVENT_TYPE>", "payload": { ... } }`.

### 3.1. Події від клієнта до сервера (`Client → Server`)

| Тип події | Призначення | Приклад `payload` |
| :--- | :--- | :--- |
| `PING_LOCATION` | Передача поточних GPS-координат виконавця кожні 10 сек (оновлює `geo:executors` та TTL 30 сек) | `{ "lat": 50.4501, "lng": 30.5234 }` |

* Діє лише для виконавця з `can_execute`, який уже онлайн (`PUT /executor/status`). Межі: `lat` ±85.05112878, `lng` ±180, лише числа, без зайвих полів.
* Відповіді немає. Некоректні, невідомі та відхилені повідомлення ігноруються; якщо сесія вже недійсна, з'єднання закривається (`1008`). Максимальний розмір повідомлення — 4 КіБ.

### 3.2. Події від сервера до клієнта (`Server → Client`)

| Тип події (`type`) | Отримувач | Призначення | Приклад `payload` |
| :--- | :--- | :--- | :--- |
| `PHONE_VERIFIED` | Користувач, який підтвердив номер | Телефон підтверджено через Telegram-бот | `{ "phone": "+380*******67", "phone_verified": true, "can_execute": true }` |
| `NEW_NEARBY_ORDER` | Виконавці в радіусі 2 км | Нове доручення у статусі `SEARCHING` з'явилося поблизу | `{ "order_id": "...", "category": "PET_WALKING", "reward_amount": 20000, "distance_meters": 320 }` |
| `ORDER_TAKEN` | Виконавці в радіусі 2 км | Прибрати доручення зі стрічки пошуку (його прийняв інший сусід) | `{ "order_id": "a1b2c3d4-..." }` |
| `ORDER_STATUS_CHANGED` | Замовник та Виконавець замовлення | Миттєве оновлення екрана при будь-якому переході FSM, зокрема відкритті та вирішенні спору | `{ "order_id": "a1b2c3d4-...", "status": "PENDING_CONFIRMATION", "updated_at": "2026-12-02T01:20:00Z" }` |