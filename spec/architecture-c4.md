# Архітектурні діаграми

## C1: System Context

```mermaid
---
config:
  theme: dark
  flowchart:
    wrappingWidth: 500
  themeVariables:
    fontSize: 16px
    lineColor: "#cecece"
    textColor: "#ffffff"
---
flowchart TB
    subgraph Users ["Користувачі"]
        direction LR
        customer["<b>Замовник</b>"]
        neighbor["<b>Виконавець</b>"]
        moderator["<b>Модератор</b>"]
    end

    subgraph Core ["Система"]
        direction TB
        system["<b>Сусід-помічник</b><br/><small>Матчинг, трекінг і безпечна угода</small>"]
    end

    subgraph External ["Зовнішні сервіси"]
        direction LR
        oauth["<b>OAuth</b><br/><small>Вхід через Google</small>"]
        payment["<b>Платіжний шлюз</b><br/><small>Холд і виплата коштів</small>"]
        geocoder["<b>Геосервіс</b><br/><small>Карти та пошук адрес</small>"]
        telegram["<b>Telegram</b><br/><small>Підтвердження телефону</small>"]
    end

    customer --->|"Створює доручення"| system
    neighbor --->|"Виконує доручення"| system
    moderator --->|"Вирішує спори"| system

    system --->|"Авторизація"| oauth
    system --->|"Оплати та повернення"| payment
    system --->|"Адреси та маршрути"| geocoder
    system <--->|"Bot API: контакт"| telegram

    style Users fill:none,stroke:#666666,stroke-dasharray: 5 5
    style Core fill:none,stroke:#666666,stroke-dasharray: 5 5
    style External fill:none,stroke:#666666,stroke-dasharray: 5 5

    style customer fill:#0b4884,stroke:#3b82f6,color:#ffffff
    style neighbor fill:#128017,stroke:#0b4d0f,color:#ffffff
    style moderator fill:#823f16,stroke:#47220b,color:#ffffff
    style system fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style oauth fill:#4b5563,stroke:#9ca3af,color:#ffffff
    style payment fill:#4b5563,stroke:#9ca3af,color:#ffffff
    style geocoder fill:#4b5563,stroke:#9ca3af,color:#ffffff
    style telegram fill:#4b5563,stroke:#9ca3af,color:#ffffff
```

## C2: Containers

```mermaid
---
config:
  theme: dark
  flowchart:
    wrappingWidth: 500
    rankSpacing: 90
  themeVariables:
    fontSize: 16px
    lineColor: "#cecece"
    textColor: "#ffffff"
---
flowchart TB
    subgraph System ["Система «Сусід-помічник»"]
        direction TB
        pwa["<b>PWA Web Client</b><br/><small>React, Vite, TypeScript<br/>Service Worker, IndexedDB</small>"]

        subgraph Monolith ["Backend Monolith (один процес Node.js)"]
            direction LR
            api["<b>REST API</b><br/><small>/api/v1: FSM, Saga, спори</small>"]
            ws["<b>WebSocket</b><br/><small>/ws/v1: статуси та геоподії</small>"]
            workers["<b>Фонові воркери</b><br/><small>Тайм-аути, повтори платежів, присутність</small>"]
        end

        subgraph Storage ["Сховища даних"]
            direction LR
            s3[("<b>S3 Storage</b><br/><small>reports/ (TTL 14 днів), disputes/</small>")]
            redis[("<b>Redis</b><br/><small>Сесії, GEO виконавців, токени Telegram, черга виплат</small>")]
            postgres[("<b>PostgreSQL</b><br/><small>ACID замовлення, PII GUID, пошук 2 км</small>")]
        end
    end

    oauth["<b>OAuth</b><br/><small>Google ID Token</small>"]
    payment["<b>Платіжний шлюз</b><br/><small>Stripe (mock / sandbox / production)</small>"]
    telegram["<b>Telegram Bot API</b><br/><small>mock, long polling або вебхук</small>"]

    telegram -->|"Вебхук /webhooks/telegram"| api
    api -->|"sendMessage, getUpdates (polling)"| telegram
    pwa -.->|"Посилання на бот"| telegram
    pwa <-->|"REST /api/v1"| api
    pwa <-->|"WSS /ws/v1"| ws
    pwa -.->|"Фото (Presigned URL)"| s3

    api -->|"Події після коміту"| ws
    api -->|"Presigned URL, HeadObject, CopyObject"| s3
    api <-->|"Сесії, GEOADD, LPUSH"| redis
    api <-->|"SQL / ACID, геопошук"| postgres
    ws -->|"Перевірка сесії, PING_LOCATION"| redis
    ws -->|"Перевірка акаунта"| postgres
    workers <-->|"BRPOP, очищення geo:executors"| redis
    workers <-->|"SQL / ACID"| postgres
    api -->|"Перевірка токена"| oauth
    api -->|"HOLD, CAPTURE, PAYOUT, REFUND"| payment
    payment -->|"Вебхуки"| api
    workers -->|"Повтори та тайм-аути"| payment

    style System fill:none,stroke:#666666,stroke-dasharray: 5 5
    style Monolith fill:none,stroke:#60a5fa,stroke-dasharray: 5 5
    style Storage fill:none,stroke:#666666,stroke-dasharray: 5 5

    style pwa fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style api fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style ws fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style workers fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style s3 fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
    style redis fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
    style postgres fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
    style oauth fill:#4b5563,stroke:#9ca3af,color:#ffffff
    style payment fill:#4b5563,stroke:#9ca3af,color:#ffffff
    style telegram fill:#4b5563,stroke:#9ca3af,color:#ffffff
```

> Геосервіс із C1 бекенд викликає лише для зворотного геокодування (`modules/geo`, ADR_014); маршрути не будуються.

## C3: Backend Components

```mermaid
---
config:
  theme: dark
  flowchart:
    wrappingWidth: 500
    rankSpacing: 90
  themeVariables:
    fontSize: 16px
    lineColor: "#cecece"
    textColor: "#ffffff"
---
flowchart TB
    subgraph Backend ["Backend Monolith"]
        direction TB

        subgraph Modules ["Модулі Fastify"]
            direction LR
            auth["<b>Auth</b><br/><small>Google OAuth, сесії</small>"]
            users["<b>Users / PII</b><br/><small>Профіль, Telegram-вебхук, GDPR-видалення</small>"]
            executor["<b>Executor</b><br/><small>Присутність (код у modules/orders)</small>"]
            orders["<b>Orders / FSM</b><br/><small>Переходи, фото, ідемпотентність</small>"]
            disputes["<b>Disputes</b><br/><small>Маршрути та читання спорів</small>"]
            hub["<b>WebSocket Hub</b><br/><small>modules/realtime</small>"]
        end

        saga["<b>Payment Saga</b><br/><small>Оркестратор і адаптер шлюзу</small>"]

        subgraph Workers ["Фонові воркери"]
            direction LR
            searchWorker["<b>SearchTimeoutWorker</b><br/><small>Кожні 15 с</small>"]
            confirmWorker["<b>AutoConfirmWorker</b><br/><small>Кожні 30 с</small>"]
            retryWorker["<b>PaymentRetryWorker</b><br/><small>9 повторів, ~23 год</small>"]
            staleWorker["<b>StaleExecutorWorker</b><br/><small>Кожні 10 с</small>"]
        end
    end

    subgraph Storage ["Сховища даних"]
        direction LR
        postgres[("<b>PostgreSQL</b>")]
        redis[("<b>Redis</b>")]
        s3[("<b>S3 Storage</b>")]
    end

    disputes -->|"Відкриття та вердикт"| orders
    orders -->|"Кроки саги"| saga
    orders -->|"Подія після коміту"| hub
    auth -->|"Закрити при logout"| hub
    users -->|"Закрити при видаленні"| hub
    users -->|"Перевірка спорів, [REDACTED]"| disputes
    searchWorker -->|"expireSearch"| orders
    confirmWorker -->|"autoConfirm"| orders
    retryWorker -->|"retry"| saga
    staleWorker -->|"removeStale"| executor
    users -->|"PHONE_VERIFIED"| hub
    hub -->|"PING_LOCATION"| executor
    hub -->|"Отримувачі в 2 км"| executor

    auth -->|"users, pii_profiles"| postgres
    auth -->|"session:{token_hash}"| redis
    users -->|"PII (AES-256-GCM)"| postgres
    users -->|"Сесія, tg_*, видалення geo"| redis
    executor -->|"can_execute"| postgres
    executor -->|"geo:executors, online TTL"| redis
    orders -->|"orders, order_pii, audit_logs, idempotency_keys"| postgres
    orders -->|"Presigned URL, HeadObject, копія доказу"| s3
    disputes -->|"disputes"| postgres
    disputes -->|"Presigned GET"| s3
    hub -->|"Handshake: сесія"| redis
    hub -->|"Handshake: акаунт"| postgres
    saga -->|"saga_steps, audit_logs"| postgres
    saga -->|"LPUSH queue:payment_retries"| redis
    retryWorker -->|"BRPOP"| redis
    searchWorker -->|"Прострочені"| postgres
    confirmWorker -->|"Прострочені"| postgres

    style Backend fill:none,stroke:#666666,stroke-dasharray: 5 5
    style Modules fill:none,stroke:#666666,stroke-dasharray: 5 5
    style Workers fill:none,stroke:#666666,stroke-dasharray: 5 5
    style Storage fill:none,stroke:#666666,stroke-dasharray: 5 5

    style auth fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style users fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style executor fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style orders fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style disputes fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style hub fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style saga fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style searchWorker fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style confirmWorker fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style retryWorker fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style staleWorker fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style postgres fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
    style redis fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
    style s3 fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
```

> Зовнішні виклики (Google, Telegram, платіжний шлюз) показані на C2. Рішення, що стоять за діаграмами, описані в [`adr/`](adr/).
