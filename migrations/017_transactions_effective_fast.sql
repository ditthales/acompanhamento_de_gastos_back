-- BE-134 · Lista de lançamentos rápida com muitos dados.
-- A view somava as partes de todos os lançamentos do banco antes de filtrar. Agora soma só as dos
-- lançamentos pedidos, pela chave primária de transaction_shares. Nenhum valor muda.

-- Up Migration

CREATE OR REPLACE VIEW transactions_effective WITH (security_invoker = true) AS
SELECT t.id, t.workspace_id, t.cycle_id, t.type, t.account_id, t.category_id, t.description,
       t.amount_cents, t.occurred_on, t.due_date, t.settled_at, t.counterparty_person_id,
       t.split_rule_id, t.installment_plan_id, t.installment_number, t.recurring_template_id,
       t.notes, t.created_by, t.created_at, t.updated_at, t.deleted_at,
       t.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                   WHERE sh.transaction_id = t.id), 0) AS my_amount_cents,
       t.paid_by_person_id
FROM transactions t
WHERE t.deleted_at IS NULL;

-- Down Migration

-- Como na migração 009.
CREATE OR REPLACE VIEW transactions_effective WITH (security_invoker = true) AS
SELECT t.id, t.workspace_id, t.cycle_id, t.type, t.account_id, t.category_id, t.description,
       t.amount_cents, t.occurred_on, t.due_date, t.settled_at, t.counterparty_person_id,
       t.split_rule_id, t.installment_plan_id, t.installment_number, t.recurring_template_id,
       t.notes, t.created_by, t.created_at, t.updated_at, t.deleted_at,
       t.amount_cents - COALESCE(s.others_cents, 0) AS my_amount_cents,
       t.paid_by_person_id
FROM transactions t
LEFT JOIN (SELECT transaction_id, SUM(amount_cents) AS others_cents
           FROM transaction_shares GROUP BY transaction_id) s
       ON s.transaction_id = t.id
WHERE t.deleted_at IS NULL;
