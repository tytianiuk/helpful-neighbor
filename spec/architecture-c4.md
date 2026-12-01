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
    end

    customer --->|"Створює доручення"| system
    neighbor --->|"Виконує доручення"| system
    moderator --->|"Вирішує спори"| system

    system --->|"Авторизація"| oauth
    system --->|"Оплати та повернення"| payment
    system --->|"Адреси та маршрути"| geocoder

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
        pwa["<b>PWA Web Client</b><br/><small>React, IndexedDB (офлайн-черга)</small>"]
        api["<b>Backend Monolith</b><br/><small>REST API v1, WebSockets, FSM, Saga</small>"]

        subgraph Storage ["Сховища даних"]
            direction LR
            s3[("<b>S3 Storage</b><br/><small>Фотозвіти (TTL 14 днів)</small>")]
            redis[("<b>Redis</b><br/><small>Геопошук 2 км, черги</small>")]
            postgres[("<b>PostgreSQL</b><br/><small>ACID замовлення, PII GUID</small>")]
        end
    end

    pwa <-->|"REST / WSS (TLS 1.3)"| api
    pwa -.->|"Фото (Presigned URL)"| s3

    api -->|"Presigned URL та TTL"| s3
    api <-->|"GEOADD / GEORADIUS"| redis
    api <-->|"SQL / ACID"| postgres

    style System fill:none,stroke:#666666,stroke-dasharray: 5 5
    style Storage fill:none,stroke:#666666,stroke-dasharray: 5 5

    style pwa fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style api fill:#1168bd,stroke:#60a5fa,color:#ffffff
    style s3 fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
    style redis fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
    style postgres fill:#1e3a5f,stroke:#38bdf8,color:#ffffff
```