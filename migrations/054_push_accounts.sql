-- BE-213 · Um aparelho recebe as notificações de todas as contas logadas nele (D-051).

-- Up Migration

ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_endpoint_key;
ALTER TABLE push_subscriptions ADD UNIQUE (endpoint, user_id);

-- Down Migration

-- Volta a ser de uma conta só: fica a usada por último.
DELETE FROM push_subscriptions s
 USING push_subscriptions other
 WHERE other.endpoint = s.endpoint
   AND (other.last_seen_at, other.id) > (s.last_seen_at, s.id);
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_endpoint_user_id_key;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_endpoint_key UNIQUE (endpoint);
