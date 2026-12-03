-- Міграція 001: початкова схема БД «Сусід-помічник»

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Ізольований контур персональних даних (AES-256-GCM на рівні застосунку)
CREATE TABLE pii_profiles (
    user_guid        UUID PRIMARY KEY,
    google_sub_hash  VARCHAR(64) UNIQUE NOT NULL, -- SHA-256 від Google sub для входу
    full_name_enc    BYTEA NOT NULL,
    phone_enc        BYTEA,
    home_address_enc BYTEA,
    phone_verified   BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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
