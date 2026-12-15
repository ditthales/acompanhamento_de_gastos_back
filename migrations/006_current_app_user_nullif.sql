-- BE-004 · current_app_user() trata app.user_id vazio como "sem usuário".
--
-- Numa conexão nova, current_setting('app.user_id', true) é NULL. Mas depois que uma transação
-- define o valor com set_config(..., true) (= SET LOCAL), no fim dela o valor não volta a NULL:
-- fica '' naquela conexão. Com o cast direto para uuid, qualquer consulta que passasse pelo RLS
-- numa conexão reaproveitada do pool sem set_config falhava com 22P02 em vez de devolver zero
-- linhas. Com NULLIF, '' vira NULL, is_member() dá false e o RLS devolve zero linhas.
-- Mesma mudança na modelagem, seção 11.3.

-- Up Migration

CREATE OR REPLACE FUNCTION current_app_user() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

-- Down Migration

CREATE OR REPLACE FUNCTION current_app_user() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT current_setting('app.user_id', true)::uuid $$;
