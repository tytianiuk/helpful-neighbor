# Сусід-помічник (Neighbor-Helper) — MVP

Гіперлокальна платформа мікродоручень (вигул тварин, доставка продуктів, дрібна побутова допомога) у радіусі **2 км**. Проєкт реалізується за підходом **Architecture & Specs as Code** на базі модульного моноліту (Node.js) та клієнтського PWA (React).

## Технологічний стек

* **Backend:** Node.js (Modular Monolith, REST API + WebSockets)
* **Frontend:** React PWA (офлайн-черга дій в `IndexedDB`)
* **Primary DB:** PostgreSQL 16 (ACID-транзакції, ізольований контур PII із шифруванням AES-256)
* **In-Memory / Geo:** Redis 7 (`GEO` пошук у радіусі 2 км, сесії, черга повторних виплат)
* **Object Storage:** AWS S3 / LocalStack (пряме завантаження фотозвітів через Presigned URL, автовидалення через 14 днів)

## Структура документації (`spec/`)

```text
├── docker-compose.yml          # Локальна інфраструктура
├── .env.example                # Шаблон змінних середовища
└── spec/
    ├── fr.md                   # Функціональні вимоги
    ├── nfr.md                  # Нефункціональні вимоги
    ├── architecture-c4.md      # Діаграми архітектури C4
    ├── data-model.md           # ER-діаграма, SQL, ключі Redis/S3
    ├── api-v1.md               # Контракти REST API (/api/v1) та події WebSockets (/ws/v1)
    ├── processes/
    │   ├── order-fsm.md        # Автомат станів замовлення (FSM) та фонові таймери
    │   ├── payment-saga.md     # Оркестрація платежів (HOLD/CAPTURE/PAYOUT/REFUND)
    │   └── photo-offline-sync.md # Завантаження фото в S3 та синхронізація IndexedDB
    └── adr/                    # Architectural Decision Records (ADR 001–008)
```

## Швидкий старт інфраструктури

1. Скопіюй шаблон конфігурації та встав у `.env` безкоштовний токен `LOCALSTACK_AUTH_TOKEN` з кабінету `app.localstack.cloud`:
   ```bash
   cp .env.example .env
   ```
2. Підніми PostgreSQL, Redis та LocalStack у Docker:
   ```bash
   docker compose up -d
   ```
3. Перевір статус контейнерів (`nh-postgres`, `nh-redis`, `nh-s3`):
   ```bash
   docker compose ps
   ```
   Перевірити готовність локального S3 (LocalStack) можна за адресою `http://localhost:9000/_localstack/health`.