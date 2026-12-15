-- BE-002 · Tabelas e índices (modelagem, seção 11.1), na ordem do DDL, que já respeita as FKs.
-- Mais a função e os gatilhos set_updated_at para as tabelas com updated_at.

-- Up Migration

-- =========================================================
-- Identidade e multiusuário
-- =========================================================
CREATE TABLE users (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email         citext NOT NULL UNIQUE,
    display_name  text   NOT NULL,
    locale        text   NOT NULL DEFAULT 'pt-BR',
    timezone      text   NOT NULL DEFAULT 'America/Sao_Paulo',
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    deleted_at    timestamptz
);

CREATE TABLE workspaces (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name          text    NOT NULL,
    currency      char(3) NOT NULL DEFAULT 'BRL',
    created_by    uuid    NOT NULL REFERENCES users(id),
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    archived_at   timestamptz
);

CREATE TABLE workspace_members (
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id       uuid NOT NULL REFERENCES users(id)      ON DELETE CASCADE,
    role          workspace_role NOT NULL DEFAULT 'owner',
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX ON workspace_members (user_id);

-- Pessoas com quem o dinheiro é dividido ou trocado (eu, parceira, mãe, pai...)
CREATE TABLE people (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name            text NOT NULL,
    is_self         boolean NOT NULL DEFAULT false,
    linked_user_id  uuid REFERENCES users(id),   -- futuro: a pessoa também usa o app
    notes           text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    archived_at     timestamptz,
    UNIQUE (workspace_id, id)
);
CREATE UNIQUE INDEX people_one_self_per_ws ON people (workspace_id) WHERE is_self;
CREATE UNIQUE INDEX people_name_per_ws     ON people (workspace_id, lower(name)) WHERE archived_at IS NULL;

-- =========================================================
-- Cadastros: contas/cartões e categorias
-- =========================================================
CREATE TABLE accounts (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id        uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name                text NOT NULL,
    kind                account_kind NOT NULL,
    institution         text,
    closing_day         smallint CHECK (closing_day BETWEEN 1 AND 31),
    due_day             smallint CHECK (due_day     BETWEEN 1 AND 31),
    credit_limit_cents  bigint   CHECK (credit_limit_cents >= 0),
    color               text,
    sort_order          integer NOT NULL DEFAULT 0,
    created_at          timestamptz NOT NULL DEFAULT now(),
    archived_at         timestamptz,
    UNIQUE (workspace_id, id),
    CHECK (kind <> 'credit_card' OR due_day IS NOT NULL)
);
CREATE UNIQUE INDEX accounts_name_per_ws ON accounts (workspace_id, lower(name)) WHERE archived_at IS NULL;

CREATE TABLE categories (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    parent_id     uuid,
    code          varchar(8),
    name          text NOT NULL,
    scope         category_scope NOT NULL DEFAULT 'expense',
    color         text,
    sort_order    integer NOT NULL DEFAULT 0,
    created_at    timestamptz NOT NULL DEFAULT now(),
    archived_at   timestamptz,
    UNIQUE (workspace_id, id),
    FOREIGN KEY (workspace_id, parent_id) REFERENCES categories (workspace_id, id),
    CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE UNIQUE INDEX categories_code_per_ws ON categories (workspace_id, upper(code))
    WHERE code IS NOT NULL AND archived_at IS NULL;

-- =========================================================
-- Ciclos (equivalente às abas mensais) e faturas
-- =========================================================
CREATE TABLE cycles (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id     uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    label            text NOT NULL,                 -- ex.: 'nov-dez-26'
    reference_month  date NOT NULL,                 -- 1º dia do mês em que o ciclo começa
    start_date       date NOT NULL,
    end_date         date NOT NULL,
    status           cycle_status NOT NULL DEFAULT 'planned',
    notes            text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    closed_at        timestamptz,
    UNIQUE (workspace_id, id),
    CONSTRAINT cycles_reference_month_per_ws UNIQUE (workspace_id, reference_month),
    CHECK (end_date >= start_date),
    CHECK (reference_month = date_trunc('month', reference_month)::date),
    EXCLUDE USING gist (workspace_id WITH =, daterange(start_date, end_date, '[]') WITH &&)
);
-- No máximo um ciclo "atual" por workspace
CREATE UNIQUE INDEX cycles_one_open_per_ws ON cycles (workspace_id) WHERE status = 'open';

-- Fatura de um cartão num ciclo: é ela que se marca como paga no checklist
CREATE TABLE account_statements (
    id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id           uuid NOT NULL,
    account_id             uuid NOT NULL,
    cycle_id               uuid NOT NULL,
    closing_date           date,
    due_date               date,
    settled_at             timestamptz,             -- "pg"
    settled_amount_cents   bigint,
    created_at             timestamptz NOT NULL DEFAULT now(),
    UNIQUE (account_id, cycle_id),
    FOREIGN KEY (workspace_id, account_id) REFERENCES accounts (workspace_id, id),
    FOREIGN KEY (workspace_id, cycle_id)   REFERENCES cycles   (workspace_id, id) ON DELETE CASCADE
);

-- =========================================================
-- Regras de divisão (aba "divisão")
-- =========================================================
CREATE TABLE split_rules (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name          text NOT NULL,                     -- ex.: 'Casal proporcional à renda'
    method        split_method NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    archived_at   timestamptz,
    UNIQUE (workspace_id, id)
);

CREATE TABLE split_rule_participants (
    workspace_id   uuid NOT NULL,
    split_rule_id  uuid NOT NULL,
    person_id      uuid NOT NULL,
    percent        numeric(7,4) CHECK (percent BETWEEN 0 AND 100),   -- method = percent
    income_cents   bigint       CHECK (income_cents >= 0),           -- method = income_proportional
    PRIMARY KEY (split_rule_id, person_id),
    FOREIGN KEY (workspace_id, split_rule_id) REFERENCES split_rules (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, person_id)     REFERENCES people      (workspace_id, id)
);

-- =========================================================
-- Parcelamentos e modelos recorrentes
-- =========================================================
CREATE TABLE installment_plans (
    id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id              uuid NOT NULL,
    account_id                uuid NOT NULL,         -- o "local" da planilha (cartão, loja, empréstimo)
    category_id               uuid,
    split_rule_id             uuid,                  -- NULL = 100% meu
    description               text NOT NULL,
    installment_amount_cents  bigint   NOT NULL CHECK (installment_amount_cents > 0),
    installments_count        smallint NOT NULL CHECK (installments_count BETWEEN 1 AND 480),
    first_reference_month     date     NOT NULL,     -- ciclo da parcela 1
    total_amount_cents        bigint,                -- informativo (valor da compra)
    purchase_date             date,
    created_at                timestamptz NOT NULL DEFAULT now(),
    cancelled_at              timestamptz,           -- quitado antecipadamente / cancelado
    UNIQUE (workspace_id, id),
    CHECK (first_reference_month = date_trunc('month', first_reference_month)::date),
    FOREIGN KEY (workspace_id, account_id)    REFERENCES accounts    (workspace_id, id),
    FOREIGN KEY (workspace_id, category_id)   REFERENCES categories  (workspace_id, id),
    FOREIGN KEY (workspace_id, split_rule_id) REFERENCES split_rules (workspace_id, id)
);

CREATE TABLE recurring_templates (
    id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id            uuid NOT NULL,
    type                    entry_type NOT NULL,
    description             text   NOT NULL,          -- ex.: 'Salário', 'Condomínio', 'Mesada pai'
    amount_cents            bigint NOT NULL,
    account_id              uuid,
    category_id             uuid,
    counterparty_person_id  uuid,                     -- quem paga/recebe (ex.: pai)
    split_rule_id           uuid,
    day_of_month            smallint CHECK (day_of_month BETWEEN 1 AND 31),  -- vencimento
    starts_on_month         date NOT NULL,
    ends_on_month           date,
    created_at              timestamptz NOT NULL DEFAULT now(),
    archived_at             timestamptz,
    UNIQUE (workspace_id, id),
    CHECK (ends_on_month IS NULL OR ends_on_month >= starts_on_month),
    FOREIGN KEY (workspace_id, account_id)             REFERENCES accounts    (workspace_id, id),
    FOREIGN KEY (workspace_id, category_id)            REFERENCES categories  (workspace_id, id),
    FOREIGN KEY (workspace_id, counterparty_person_id) REFERENCES people      (workspace_id, id),
    FOREIGN KEY (workspace_id, split_rule_id)          REFERENCES split_rules (workspace_id, id)
);

-- =========================================================
-- Lançamentos (despesas e receitas)
-- =========================================================
CREATE TABLE transactions (
    id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id            uuid NOT NULL,
    cycle_id                uuid NOT NULL,
    type                    entry_type NOT NULL,
    account_id              uuid,
    category_id             uuid,
    description             text   NOT NULL,
    amount_cents            bigint NOT NULL,          -- negativo = estorno/crédito
    occurred_on             date   NOT NULL,
    due_date                date,                     -- vencimento (itens fora do cartão)
    settled_at              timestamptz,              -- "pg" (itens fora do cartão)
    counterparty_person_id  uuid,                     -- fonte da receita / beneficiário
    split_rule_id           uuid,                     -- regra usada para gerar as partes
    installment_plan_id     uuid,
    installment_number      smallint,
    recurring_template_id   uuid,
    notes                   text,
    created_by              uuid REFERENCES users(id),
    created_at              timestamptz NOT NULL DEFAULT now(),
    updated_at              timestamptz NOT NULL DEFAULT now(),
    deleted_at              timestamptz,
    UNIQUE (workspace_id, id),
    CHECK ((installment_plan_id IS NULL) = (installment_number IS NULL)),
    CHECK (installment_number IS NULL OR installment_number >= 1),
    FOREIGN KEY (workspace_id, cycle_id)               REFERENCES cycles              (workspace_id, id),
    FOREIGN KEY (workspace_id, account_id)             REFERENCES accounts            (workspace_id, id),
    FOREIGN KEY (workspace_id, category_id)            REFERENCES categories          (workspace_id, id),
    FOREIGN KEY (workspace_id, counterparty_person_id) REFERENCES people              (workspace_id, id),
    FOREIGN KEY (workspace_id, split_rule_id)          REFERENCES split_rules         (workspace_id, id),
    FOREIGN KEY (workspace_id, installment_plan_id)    REFERENCES installment_plans   (workspace_id, id),
    FOREIGN KEY (workspace_id, recurring_template_id)  REFERENCES recurring_templates (workspace_id, id)
);
CREATE UNIQUE INDEX transactions_installment_once
    ON transactions (installment_plan_id, installment_number) WHERE deleted_at IS NULL;
-- Um lançamento por recorrente e ciclo, contando os excluídos: item apagado não volta (BE-094)
CREATE UNIQUE INDEX transactions_recurring_once
    ON transactions (recurring_template_id, cycle_id) WHERE recurring_template_id IS NOT NULL;
CREATE INDEX transactions_cycle    ON transactions (workspace_id, cycle_id)    WHERE deleted_at IS NULL;
CREATE INDEX transactions_account  ON transactions (account_id, cycle_id)      WHERE deleted_at IS NULL;
CREATE INDEX transactions_category ON transactions (workspace_id, category_id) WHERE deleted_at IS NULL;

-- Parte de um lançamento que é de OUTRA pessoa (o resto é meu)
CREATE TABLE transaction_shares (
    workspace_id    uuid NOT NULL,
    transaction_id  uuid NOT NULL,
    person_id       uuid NOT NULL,
    amount_cents    bigint NOT NULL,
    PRIMARY KEY (transaction_id, person_id),
    FOREIGN KEY (workspace_id, transaction_id) REFERENCES transactions (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, person_id)      REFERENCES people       (workspace_id, id)
);
CREATE INDEX ON transaction_shares (workspace_id, person_id);

-- Acertos: dinheiro que a pessoa me passou (+) ou que eu passei a ela (−)
CREATE TABLE settlements (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL,
    person_id     uuid NOT NULL,
    cycle_id      uuid NOT NULL,     -- ciclo ao qual o acerto se refere
    account_id    uuid,
    amount_cents  bigint NOT NULL CHECK (amount_cents <> 0),
    settled_on    date NOT NULL,
    notes         text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, person_id)  REFERENCES people   (workspace_id, id),
    FOREIGN KEY (workspace_id, cycle_id)   REFERENCES cycles   (workspace_id, id),
    FOREIGN KEY (workspace_id, account_id) REFERENCES accounts (workspace_id, id)
);
CREATE INDEX ON settlements (workspace_id, person_id, cycle_id);

-- =========================================================
-- updated_at automático
-- =========================================================
CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER users_updated_at        BEFORE UPDATE ON users        FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER workspaces_updated_at   BEFORE UPDATE ON workspaces   FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER transactions_updated_at BEFORE UPDATE ON transactions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Down Migration

DROP TABLE settlements CASCADE;
DROP TABLE transaction_shares CASCADE;
DROP TABLE transactions CASCADE;
DROP TABLE recurring_templates CASCADE;
DROP TABLE installment_plans CASCADE;
DROP TABLE split_rule_participants CASCADE;
DROP TABLE split_rules CASCADE;
DROP TABLE account_statements CASCADE;
DROP TABLE cycles CASCADE;
DROP TABLE categories CASCADE;
DROP TABLE accounts CASCADE;
DROP TABLE people CASCADE;
DROP TABLE workspace_members CASCADE;
DROP TABLE workspaces CASCADE;
DROP TABLE users CASCADE;

DROP FUNCTION set_updated_at();
