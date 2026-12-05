# ADR 013: Платіжний шлюз Stripe з режимами `mock` / `sandbox` / `production`

**Статус:** Прийнято

## Контекст
Замість локальної заглушки потрібен адаптер зовнішнього шлюзу для `HOLD`, `CAPTURE`, `PAYOUT`, `REFUND` (ADR_006) із вебхуками (`nfr.md` §2). Вимоги: перевірка локально без реальних грошей, бізнес-реєстрації та (для тестів) інтернету; дані карток не проходять через наш сервер (`nfr.md` §9).

## Рішення

### Провайдер
**Stripe**, REST API напряму через `fetch` (без SDK). Адаптер живе в `src/modules/payments/` за портом `PaymentGateway`.

### Режими (`PAYMENT_GATEWAY_MODE`)

| Режим | Мережа | Вимоги конфігурації |
| :--- | :--- | :--- |
| `mock` (типовий) | немає | нічого; з `NODE_ENV=production` процес не стартує |
| `sandbox` | Stripe Test Mode | `PAYMENT_GATEWAY_SECRET=sk_test_…`, `PAYMENT_WEBHOOK_SECRET=whsec_…` |
| `production` | Stripe Live | `sk_live_…`, `whsec_…` |

`mock` породжує вебхук-події тієї самої форми й з тим самим підписом, що й Stripe, тому розбір і обробка подій спільні для всіх режимів. `PAYMENT_MOCK_HOLD=sync|async` перемикає спосіб підтвердження холду, `PAYMENT_MOCK_FAIL` (перелік `hold,capture,payout,refund`) імітує відмови.

### Підтвердження `HOLD`
- **`mock` + `sync`:** результат одразу, `POST /orders` повертає `SEARCHING`.
- **`sandbox` / `production`:** Stripe Checkout Session із `capture_method=manual`. `POST /orders` повертає `PENDING_PAYMENT` та `payment.checkout_url`; у `SEARCHING` замовлення переводить вебхук. До підтвердження `saga_steps.HOLD` лишається `PENDING`, а `gateway_tx_id` містить ID сесії (після підтвердження – ID PaymentIntent).
- **`mock` + `async`:** той самий потік без редіректу; результат імітує `POST /orders/{id}/mock-payment`.
- **Тайм-аут оплати – 30 хв** від створення (мінімальний строк Checkout Session). `SearchTimeoutWorker` перед скасуванням запитує стан у шлюзу: оплачений холд підтверджується (страховка від загубленого вебхука), інакше сесія закривається, а замовлення переходить у `CANCELLED`. Якщо шлюз недоступний, замовлення чекає наступного проходу.
- **Пізній холд** (оплата пройшла після скасування) одразу компенсується кроком `REFUND`.

### Операції та ідемпотентність
Кожен мутуючий запит несе `Idempotency-Key` = `{order_id}:{step_type}` (закриття Checkout Session – `{order_id}:HOLD:expire`). Тайм-аут запиту – 5 с. Версія API фіксується заголовком `Stripe-Version: 2026-11-18.endive`.

| Крок | Stripe |
| :--- | :--- |
| `HOLD` | `POST /v1/checkout/sessions`; `metadata.order_id`, жодних PII, опису чи адреси |
| `CAPTURE` | читання PaymentIntent; якщо ще не `succeeded` – `POST /v1/payment_intents/{id}/capture` |
| `REFUND` | незахоплений PaymentIntent – `/cancel`; захоплений – `POST /v1/refunds` |
| `PAYOUT` | **симуляція** (див. нижче) |

### `PAYOUT`
Переказ конкретному виконавцю вимагає Stripe Connect: онбордингу виконавця та зберігання його `acct_id`, чого в моделі даних немає. Тому:
- `mock` і `sandbox`: крок успішний без запиту до шлюзу, `gateway_tx_id = sim_po_{idempotency_key}`;
- `production`: адаптер відмовляє, крок іде в чергу повторів і зрештою стає `FAILED`.

Справжні виплати потребують окремого ADR.

### Вебхуки
`POST /api/v1/webhooks/payments`, без сесії. Заголовок `Stripe-Signature: t=<unix>,v1=<hex>`, де `v1 = HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<сире тіло>")`. Порівняння за сталий час, допуск `t` ±5 хв; невірний підпис – `401`.

| Подія | Дія |
| :--- | :--- |
| `payment_intent.amount_capturable_updated` | `HOLD` → `SUCCEEDED`, замовлення → `SEARCHING` |
| `checkout.session.expired` | `HOLD` → `FAILED`, замовлення → `CANCELLED` |
| `payment_intent.succeeded` | `CAPTURE` → `SUCCEEDED`, далі `PAYOUT` |
| `payment_intent.canceled`, `charge.refunded` | `REFUND` → `SUCCEEDED`, `HOLD` → `COMPENSATED`; без кроку `REFUND` у `PENDING_PAYMENT` – відмова холду |
| `refund.failed` | `REFUND` → `FAILED`, `audit_logs`: `PAYMENT_REFUND_FAILED` |

Інші типи, невідомі замовлення, невідповідність суми чи валюти та чужий `livemode` отримують `200` без змін.

**Повторна доставка:** ідентифікатор події резервується в `idempotency_keys` (нульовий `user_guid`, `idem_key = SHA-256(event.id)`, операція `PAYMENT_WEBHOOK`) в одній транзакції зі зміною стану. Мережеві продовження (`PAYOUT`, `REFUND`) виконуються після коміту й повторно при дублікаті: вони ідемпотентні, тож збій між комітом і викликом не губить крок. Тимчасовий збій – `500`, шлюз повторить доставку.

## Альтернативи
- **LiqPay Sandbox:** орієнтований на Україну, але ключі пісочниці потребують реєстрації мерчанта, немає заголовка `Idempotency-Key`, виплата на картку (`p2pcredit`) вимагає окремої угоди.
- **Серверне підтвердження тестовою карткою** (`pm_card_visa`): синхронно й без редіректу, але працює лише в test mode і не відповідає бойовому потоку.
- **Stripe SDK:** зайва залежність заради кількох запитів.
- **Окрема таблиця чи ключі Redis для подій вебхука:** `idempotency_keys` уже дає атомарність із переходом стану.

## Наслідки
- Бойовий акаунт Stripe недоступний для бізнесу, зареєстрованого в Україні; для запуску потрібна юрособа в підтримуваній країні або інший адаптер за тим самим портом.
- У `production` виконавець не отримує виплату, доки не реалізовано Connect.
- Авторизація картки живе близько 7 днів: надто довге виконання чи спір можуть зробити `CAPTURE` неможливим.
- Stripe зберігає відповідь за ключем ідемпотентності (зокрема `500`) щонайменше 24 год. Читання стану перед `CAPTURE` / `REFUND` пом'якшує це лише частково.
- Суми, менші за мінімум Stripe (приблизно 0,50 USD в еквіваленті), відхиляються як `402`.
- Без доставки вебхуків (локально – `stripe listen`) замовлення в `sandbox` перейде в `SEARCHING` лише при перевірці тайм-ауту оплати.
- Без міграцій, нових таблиць, статусів і ключів Redis.
