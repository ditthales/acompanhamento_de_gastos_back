-- BE-148 · Confirmação do e-mail. As contas que já existem ficam sem confirmar.

-- Up Migration

ALTER TABLE users ADD COLUMN email_verified_at timestamptz;   -- NULL = ainda não confirmou

-- Down Migration

ALTER TABLE users DROP COLUMN email_verified_at;
