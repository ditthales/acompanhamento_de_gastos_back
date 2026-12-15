-- BE-002 · Extensões e tipos enumerados (modelagem, seção 11.1).
-- Copiado literalmente da modelagem, mais a extensão unaccent (busca sem acento, BE-070).

-- Up Migration

-- =========================================================
-- Extensões
-- =========================================================
CREATE EXTENSION IF NOT EXISTS citext;      -- e-mail sem diferenciar maiúsculas
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- impedir ciclos sobrepostos
CREATE EXTENSION IF NOT EXISTS unaccent;    -- busca de lançamentos sem acento (BE-070)

-- =========================================================
-- Tipos enumerados
-- =========================================================
CREATE TYPE workspace_role   AS ENUM ('owner', 'editor', 'viewer');
CREATE TYPE account_kind     AS ENUM ('checking', 'credit_card', 'cash', 'loan', 'other');
CREATE TYPE cycle_status     AS ENUM ('planned', 'open', 'closed');
CREATE TYPE entry_type       AS ENUM ('expense', 'income');
CREATE TYPE category_scope   AS ENUM ('expense', 'income', 'both');
CREATE TYPE split_method     AS ENUM ('percent', 'income_proportional', 'equal');

-- Down Migration

DROP TYPE split_method;
DROP TYPE category_scope;
DROP TYPE entry_type;
DROP TYPE cycle_status;
DROP TYPE account_kind;
DROP TYPE workspace_role;

DROP EXTENSION IF EXISTS unaccent;
DROP EXTENSION IF EXISTS btree_gist;
DROP EXTENSION IF EXISTS citext;
