-- BE-200 · Aparelhos que recebem notificações (Web Push) e as preferências de cada pessoa.
--
-- Sem RLS, como refresh_tokens (005): a fila envia sem usuário, e sair apaga o aparelho sem app.user_id.
-- Só `src/modules/push/` acessa (regra de lint), e as consultas das rotas filtram por pessoa.

-- Up Migration

CREATE TABLE push_subscriptions (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id   uuid,                              -- refresh_tokens.family_id (o `sid` do access token)
    endpoint     text NOT NULL UNIQUE,              -- secreto: quem o tem consegue mandar pedidos ao aparelho
    p256dh       text NOT NULL,
    auth         text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON push_subscriptions (user_id);
CREATE INDEX ON push_subscriptions (session_id);

-- Uma linha só depois da primeira mudança. Os padrões também estão em `DEFAULT_PREFERENCES`.
CREATE TABLE notification_preferences (
    user_id        uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    due_reminders  boolean  NOT NULL DEFAULT true,
    hour           smallint NOT NULL DEFAULT 9 CHECK (hour BETWEEN 6 AND 21),
    days_before    smallint NOT NULL DEFAULT 1 CHECK (days_before BETWEEN 0 AND 3),
    include_income boolean  NOT NULL DEFAULT true,
    show_details   boolean  NOT NULL DEFAULT false,
    updated_at     timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions, notification_preferences TO app_user;

-- Down Migration

DROP TABLE notification_preferences;
DROP TABLE push_subscriptions;
