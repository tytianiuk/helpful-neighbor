# Автомат станів замовлення та таймери

## 1. Діаграма станів

```mermaid
---
config:
  theme: dark
---
stateDiagram-v2
    [*] --> PENDING_PAYMENT : Замовник створює доручення

    PENDING_PAYMENT --> SEARCHING : Платіжний шлюз підтвердив HOLD
    PENDING_PAYMENT --> CANCELLED : Помилка HOLD або тайм-аут оплати

    SEARCHING --> ACCEPTED : Виконавець прийняв замовлення
    SEARCHING --> CANCELLED : Замовник скасував до прийняття
    SEARCHING --> CANCELLED : Таймер 15 хв (search_expires_at)

    ACCEPTED --> IN_PROGRESS : Виконавець розпочав виконання
    ACCEPTED --> CANCELLED : Виконавець відмовився / скасування

    IN_PROGRESS --> PENDING_CONFIRMATION : Завантажено фотозвіт у S3

    PENDING_CONFIRMATION --> COMPLETED : Замовник підтвердив виконання
    PENDING_CONFIRMATION --> COMPLETED : Таймер 2 год (confirm_deadline_at)
    PENDING_CONFIRMATION --> DISPUTED : Замовник відкрив спір

    DISPUTED --> COMPLETED : Модератор: PAYOUT_EXECUTOR
    DISPUTED --> CANCELLED : Модератор: REFUND_CUSTOMER

    COMPLETED --> [*]
    CANCELLED --> [*]
```

---

## 2. Матриця переходів (Transition Matrix)

| Поточний стан | Подія / Тригер | Актор | Наступний стан | Дії системи (PostgreSQL / Redis) |
| :--- | :--- | :--- | :--- | :--- |
| `–` | Створення доручення | Замовник | `PENDING_PAYMENT` | Запис у `orders`, шифрування адреси в `order_pii`, старт кроку саги `HOLD`. |
| `PENDING_PAYMENT` | Успішний холд коштів (відповідь шлюзу або вебхук) | Payment Gateway | `SEARCHING` | `search_expires_at = NOW() + 15m`, замовлення з'являється у стрічці пошуку (2 км). |
| `PENDING_PAYMENT` | Відмова холду | Payment Gateway | `CANCELLED` | `closed_at = NOW()`, очищення `order_pii.exact_address_enc` (`NULL`). |
| `PENDING_PAYMENT` | Тайм-аут оплати 30 хв | System | `CANCELLED` | Перевірка стану холду в шлюзі та закриття Checkout Session; `HOLD` → `FAILED`, очищення `order_pii`. |
| `CANCELLED` | Холд пройшов після скасування | Payment Gateway | `CANCELLED` | Статус не змінюється; `REFUND` знімає холд, у `audit_logs` – `PAYMENT_LATE_HOLD_RELEASED`. |
| `SEARCHING` | Прийняття замовлення | Виконавець | `ACCEPTED` | Атомарний `UPDATE ... WHERE status = 'SEARCHING'`, дозвіл на розшифрування `order_pii`. |
| `SEARCHING` | Скасування або тайм-аут 15 хв | Замовник / System | `CANCELLED` | Запуск компенсації `REFUND` (зняття холду), очищення `order_pii`. |
| `ACCEPTED` | Старт виконання на місці | Виконавець | `IN_PROGRESS` | Фіксація початку робіт в `audit_logs`. |
| `ACCEPTED` | Відмова до початку робіт | Виконавець | `CANCELLED` | Запуск компенсації `REFUND`, очищення `order_pii`. |
| `IN_PROGRESS` | Підтвердження фотозвіту | Виконавець | `PENDING_CONFIRMATION` | Збереження `photo_s3_key`, `confirm_deadline_at = NOW() + 2h`, сповіщення замовнику. |
| `PENDING_CONFIRMATION` | Підтвердження або таймер 2 год | Замовник / System | `COMPLETED` | Запуск фіналізації саги (`CAPTURE` → `PAYOUT`), очищення `order_pii`. |
| `PENDING_CONFIRMATION` | Відкриття спору | Замовник | `DISPUTED` | Створення запису в `disputes`, заморожування виплати до рішення модератора. |
| `DISPUTED` | Вердикт на користь виконавця | Модератор | `COMPLETED` | `resolution = 'PAYOUT_EXECUTOR'`, запуск `CAPTURE` → `PAYOUT`, очищення `order_pii`. |
| `DISPUTED` | Вердикт на користь замовника | Модератор | `CANCELLED` | `resolution = 'REFUND_CUSTOMER'`, запуск `REFUND`, очищення `order_pii`. |

---

## 3. Фонові таймери

Фонові обробники працюють усередині модульного моноліту та забезпечують автоматичне закриття >90% угод без ручної модерації.

| Воркер | Інтервал запуску | Умова спрацьовування | Дія |
| :--- | :--- | :--- | :--- |
| `SearchTimeoutWorker` | Кожні `15 сек` | `status = 'SEARCHING' AND search_expires_at <= NOW()` | Переводить замовлення у `CANCELLED`, ініціює крок саги `REFUND`, затирає `order_pii`. |
| `SearchTimeoutWorker` | Кожні `15 сек` | `status = 'PENDING_PAYMENT' AND created_at <= NOW() - 30 хв` | Якщо холд пройшов – `SEARCHING`; інакше `CANCELLED` (ADR_013). |
| `AutoConfirmWorker` | Кожні `30 сек` | `status = 'PENDING_CONFIRMATION' AND confirm_deadline_at <= NOW()` | Переводить замовлення у `COMPLETED`, запускає `CAPTURE` та `PAYOUT`, затирає `order_pii`. |
| `StaleExecutorWorker` | Кожні `10 сек` | Відсутній ключ `executor:online:{user_guid}` (TTL 30 сек) у Redis | Видаляє `user_guid` із геоіндексу `geo:executors` (`ZREM`). |