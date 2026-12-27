-- BE-197 · Fechar a fatura com a data e o valor reais (D-044).
-- A fatura é uma projeção: data prevista e soma dos lançamentos. Fechada, vale o que o banco cobrou.
-- As duas colunas ficam à parte de closing_date, para reabrir devolver a data prevista.

-- Up Migration

ALTER TABLE account_statements
    ADD COLUMN closed_on           date,     -- quando fechou de verdade
    ADD COLUMN closed_amount_cents bigint,   -- total cobrado, já com o resto da fatura anterior
    ADD CONSTRAINT account_statements_closed_check
        CHECK ((closed_on IS NULL) = (closed_amount_cents IS NULL));

-- Como na 013, com amount_cents = valor real, se fechada; senão, projected_cents (compras + o que veio
-- da fatura anterior). O checklist, o resumo e o saldo no banco leem daqui, então não mudam.
CREATE OR REPLACE VIEW statement_totals WITH (security_invoker = true) AS
SELECT x.id, x.workspace_id, x.cycle_id, x.account_id, x.label, x.closing_date, x.due_date,
       x.settled_at, x.settled_amount_cents, x.amount_cents,
       -- sem pagamento, o valor inteiro (negativo se só houver estornos); com pagamento, o resto
       (CASE WHEN x.settled_at IS NULL THEN x.amount_cents
             ELSE GREATEST(x.amount_cents - x.carried_out_cents
                           - COALESCE(x.settled_amount_cents, x.amount_cents), 0)
        END)::bigint AS pending_cents,
       CASE WHEN x.settled_at IS NULL THEN 'open'
            WHEN x.amount_cents - x.carried_out_cents
                 <= COALESCE(x.settled_amount_cents, x.amount_cents) THEN 'paid'
            ELSE 'partial' END AS status,
       x.carried_in_cents, x.carried_out_cents, x.closed_on, x.projected_cents
FROM (
    SELECT p.*, COALESCE(p.closed_amount_cents, p.projected_cents) AS amount_cents
    FROM (
        SELECT s.id, s.workspace_id, s.cycle_id, s.account_id, a.name AS label,
               s.closing_date, s.due_date, s.settled_at, s.settled_amount_cents,
               s.closed_on, s.closed_amount_cents,
               (COALESCE((SELECT SUM(t.amount_cents) FROM transactions t
                           WHERE t.account_id = s.account_id AND t.cycle_id = s.cycle_id
                             AND t.deleted_at IS NULL AND t.type = 'expense'), 0)
                 + k.carried_in_cents)::bigint AS projected_cents,
               k.carried_in_cents, k.carried_out_cents
        FROM account_statements s
        JOIN accounts a ON a.id = s.account_id
        CROSS JOIN LATERAL (
            SELECT COALESCE(SUM(b.amount_cents) FILTER (WHERE b.to_cycle_id = s.cycle_id), 0)::bigint
                     AS carried_in_cents,
                   COALESCE(SUM(b.amount_cents) FILTER (WHERE b.from_cycle_id = s.cycle_id), 0)::bigint
                     AS carried_out_cents
            FROM balance_carryovers b
            WHERE b.account_id = s.account_id AND s.cycle_id IN (b.to_cycle_id, b.from_cycle_id)
        ) k
    ) p
) x;

-- Down Migration

-- As faturas fechadas voltam ao projetado. Tirar colunas de uma view exige recriar as que dependem
-- dela, que não mudaram aqui: a definição vem do próprio banco.
DO $$
DECLARE
    checklist text := pg_get_viewdef('cycle_checklist'::regclass);
    summary   text := pg_get_viewdef('cycle_summary'::regclass);
    settled   text := pg_get_viewdef('cycle_settled'::regclass);
BEGIN
    DROP VIEW cycle_settled;
    DROP VIEW cycle_summary;
    DROP VIEW cycle_checklist;
    DROP VIEW statement_totals;

    CREATE VIEW statement_totals WITH (security_invoker = true) AS
    SELECT x.id, x.workspace_id, x.cycle_id, x.account_id, x.label, x.closing_date, x.due_date,
           x.settled_at, x.settled_amount_cents, x.amount_cents,
           (CASE WHEN x.settled_at IS NULL THEN x.amount_cents
                 ELSE GREATEST(x.amount_cents - x.carried_out_cents
                               - COALESCE(x.settled_amount_cents, x.amount_cents), 0)
            END)::bigint AS pending_cents,
           CASE WHEN x.settled_at IS NULL THEN 'open'
                WHEN x.amount_cents - x.carried_out_cents
                     <= COALESCE(x.settled_amount_cents, x.amount_cents) THEN 'paid'
                ELSE 'partial' END AS status,
           x.carried_in_cents, x.carried_out_cents
    FROM (
        SELECT s.id, s.workspace_id, s.cycle_id, s.account_id, a.name AS label,
               s.closing_date, s.due_date, s.settled_at, s.settled_amount_cents,
               (COALESCE((SELECT SUM(t.amount_cents) FROM transactions t
                           WHERE t.account_id = s.account_id AND t.cycle_id = s.cycle_id
                             AND t.deleted_at IS NULL AND t.type = 'expense'), 0)
                 + k.carried_in_cents)::bigint AS amount_cents,
               k.carried_in_cents, k.carried_out_cents
        FROM account_statements s
        JOIN accounts a ON a.id = s.account_id
        CROSS JOIN LATERAL (
            SELECT COALESCE(SUM(b.amount_cents) FILTER (WHERE b.to_cycle_id = s.cycle_id), 0)::bigint
                     AS carried_in_cents,
                   COALESCE(SUM(b.amount_cents) FILTER (WHERE b.from_cycle_id = s.cycle_id), 0)::bigint
                     AS carried_out_cents
            FROM balance_carryovers b
            WHERE b.account_id = s.account_id AND s.cycle_id IN (b.to_cycle_id, b.from_cycle_id)
        ) k
    ) x;

    EXECUTE 'CREATE VIEW cycle_checklist WITH (security_invoker = true) AS ' || checklist;
    EXECUTE 'CREATE VIEW cycle_summary WITH (security_invoker = true) AS ' || summary;
    EXECUTE 'CREATE VIEW cycle_settled WITH (security_invoker = true) AS ' || settled;
END $$;

ALTER TABLE account_statements DROP COLUMN closed_on, DROP COLUMN closed_amount_cents;
