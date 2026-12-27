-- BE-194 · Saldo no banco no ciclo atual (D-034).
-- O valor informado fica guardado junto com o que já tinha entrado e saído no ciclo naquele momento. O
-- saldo de agora é calculado na leitura (src/modules/cycles/bank-balance.ts), então marcar, desmarcar,
-- editar ou excluir um item move o saldo sem que nenhuma rota precise lembrar.

-- Up Migration

ALTER TABLE cycles
    ADD COLUMN bank_balance_cents bigint,          -- quanto havia no banco quando foi informado
    ADD COLUMN bank_balance_settled_cents bigint,  -- cycle_settled.net_cents naquele momento
    ADD CONSTRAINT cycles_bank_balance_check
        CHECK ((bank_balance_cents IS NULL) = (bank_balance_settled_cents IS NULL));

-- Dinheiro que já entrou menos o que já saiu em cada ciclo. Vem dos pagamentos, e não de
-- `amount_cents - pending_cents` do checklist: o que passa do combinado com uma pessoa não falta neste
-- ciclo, mas também não foi recebido.
CREATE VIEW cycle_settled WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id, SUM(net_cents)::bigint AS net_cents
FROM (
    -- faturas: o total pago, inteiro ou em parte
    SELECT s.workspace_id, s.cycle_id, -COALESCE(s.settled_amount_cents, s.amount_cents) AS net_cents
    FROM statement_totals s
    WHERE s.settled_at IS NOT NULL
    UNION ALL
    -- contas e receitas, como no checklist: sem cartão, sem o que outra pessoa pagou e sem o que é com
    -- uma pessoa, que está logo abaixo
    SELECT t.workspace_id, t.cycle_id,
           CASE WHEN t.type = 'income' THEN t.amount_cents ELSE -t.amount_cents END
    FROM transactions t
    LEFT JOIN accounts a ON a.id = t.account_id
    WHERE t.deleted_at IS NULL AND t.settled_at IS NOT NULL
      AND a.kind IS DISTINCT FROM 'credit_card' AND t.paid_by_person_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM person_entries pe WHERE pe.id = t.id)
    UNION ALL
    -- pessoas: acertos e lançamentos com elas já marcados
    SELECT b.workspace_id, b.cycle_id, b.received_cents - b.paid_cents
    FROM person_cycle_balances b
    UNION ALL
    -- reservas: o aporte sai do banco, e a retirada volta
    SELECT g.workspace_id, g.cycle_id, g.withdrawn_cents - g.deposited_cents
    FROM goal_cycle_totals g
) x
GROUP BY workspace_id, cycle_id;

-- `bank_balance_settled_cents` é conta interna: não diz nada a quem lê o histórico (BE-170).
DO $$ BEGIN
    EXECUTE replace(pg_get_functiondef('audit_change()'::regprocedure),
                    $q$'created_by', 'updated_at']$q$,
                    $q$'created_by', 'updated_at', 'bank_balance_settled_cents']$q$);
END $$;

-- Down Migration

DO $$ BEGIN
    EXECUTE replace(pg_get_functiondef('audit_change()'::regprocedure),
                    $q$, 'bank_balance_settled_cents']$q$, ']');
END $$;
DROP VIEW cycle_settled;
ALTER TABLE cycles DROP COLUMN bank_balance_cents, DROP COLUMN bank_balance_settled_cents;
