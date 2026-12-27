-- BE-201 · Fila de notificações, no molde da fila de e-mails (020): uma linha por aparelho.
--
-- Sem RLS, como push_subscriptions (046): quem envia é a API, sem usuário.

-- Up Migration

CREATE TABLE push_outbox (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id uuid NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
    payload         jsonb,                          -- apagado depois do envio ou da desistência
    topic           text,                           -- a nova substitui a que ainda não saiu
    expires_at      timestamptz NOT NULL,           -- depois disso, não é mais enviada
    attempts        smallint NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    sent_at         timestamptz,
    failed_at       timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON push_outbox (next_attempt_at) WHERE sent_at IS NULL AND failed_at IS NULL;
CREATE INDEX ON push_outbox (subscription_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON push_outbox TO app_user;

-- Down Migration

DROP TABLE push_outbox;
