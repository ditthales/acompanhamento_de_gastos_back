-- BE-146 · Fila de e-mails.
--
-- O e-mail é gravado na mesma transação da ação que o causou e enviado depois (src/modules/email).
-- Sem RLS, como as tabelas de autenticação (005): quem envia é a própria API, sem usuário, e muitos
-- e-mails são de quem ainda não entrou.

-- Up Migration

CREATE TABLE email_outbox (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    to_email        citext NOT NULL,
    template        text NOT NULL,
    payload         jsonb,                          -- apagado depois do envio ou da desistência
    attempts        smallint NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    sent_at         timestamptz,
    failed_at       timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON email_outbox (next_attempt_at) WHERE sent_at IS NULL AND failed_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON email_outbox TO app_user;

-- Down Migration

DROP TABLE email_outbox;
