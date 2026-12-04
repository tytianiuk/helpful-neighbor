# Завантаження фотозвіту та офлайн-черга PWA

## 1. Пряме завантаження через Presigned URL

Щоб не навантажувати канал і оперативну пам'ять VPS передачею зображень, клієнтський застосунок завантажує фотозвіт напряму в S3-сумісне сховище (AWS S3 у продакшені / LocalStack локально):
* **Шаблон ключа:** `reports/{order_id}/{uuid}.jpg`
* **Обмеження Presigned URL:** термін дії – `5 хвилин`, метод – `PUT`, максимальний розмір – `5 МБ`, дозволений `Content-Type` – `image/jpeg` або `image/webp`.
* **Автовидалення:** правило Lifecycle бакета видаляє всі файли з префіксом `reports/` через `14 днів` після завантаження (при звичайному підтвердженні об'єкт не оновлюється, див. `nfr.md` §9).
* **Спір:** на час розгляду копія фото зберігається під `disputes/{order_id}/{uuid}.jpg` поза цим правилом (див. `data-model.md`).

---

## 2. Послідовність завантаження та офлайн-синхронізації

Якщо в момент завершення доручення у виконавця зникає мобільний зв'язок, PWA зберігає запит на зміну статусу в локальній базі `IndexedDB` і повторює його після відновлення з'єднання.

```mermaid
---
config:
  theme: dark
---
sequenceDiagram
    autonumber
    actor E as Виконавець
    participant IDB as IndexedDB
    participant API as Backend Monolith
    participant S3 as S3 / LocalStack
    participant DB as PostgreSQL

    E->>API: POST /api/v1/orders/{id}/upload-url
    API-->>E: 200 OK (presigned_url, s3_key, expires_in: 300)

    E->>S3: PUT {presigned_url} (Binary JPEG/WebP <= 5 МБ)
    S3-->>E: 200 OK

    E->>E: Генерує клієнтський Idempotency-Key (UUIDv4)
    E->>API: POST /api/v1/orders/{id}/complete (s3_key, Idempotency-Key)

    alt Відсутній інтернет (Network Error / Timeout)
        API--xE: Failed to fetch
        E->>IDB: Зберігає payload та Idempotency-Key у чергу
        Note over E,IDB: Після відновлення мережі PWA відправляє запит із черги
        IDB->>API: POST /api/v1/orders/{id}/complete (той самий Idempotency-Key)
    end

    API->>S3: HeadObject (перевірка наявності та розміру s3_key)
    S3-->>API: 200 OK (Content-Length <= 5242880)
    API->>DB: UPDATE orders SET status='PENDING_CONFIRMATION', photo_s3_key=s3_key
    API-->>E: 200 OK (PENDING_CONFIRMATION)
```

---

## 3. Валідація та захист від дублікатів

1. **Перевірка існування об'єкта:** перед переведенням замовлення у статус `PENDING_CONFIRMATION` бекенд виконує `HeadObject` у S3, перевіряючи, що `s3_key` належить поточному `order_id`, файл існує і не перевищує `5 МБ`.
2. **Ідемпотентність ретраїв:** якщо мережа обірвалася вже після того, як сервер обробив запит, повторний запит із `IndexedDB` з тим самим `Idempotency-Key` поверне збережену відповідь `200 OK` без повторної зміни стану чи дублювання записів у `audit_logs`.