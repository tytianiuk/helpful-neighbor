-- Міграція 003: збережені відповіді для Idempotency-Key (ADR_010)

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
