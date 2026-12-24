-- BE-159 · Receita não pode ficar num cartão de crédito.
-- O checklist deixa de fora o que é de cartão, e a fatura soma só despesas: a receita gravada num
-- cartão não aparecia no ciclo. A API passa a recusar, e o que já está gravado fica sem conta.
-- Ciclo fechado não muda (007).

-- Up Migration

-- Recorrente: nasce de novo como na BE-094, pendente, com o vencimento no dia do cadastro, dentro do
-- ciclo (a regra de dayInCycle, src/lib/dates.ts). O de recorrente arquivado fica como está: quem
-- arquivou e cadastrou outro no lugar veria a receita em dobro.
UPDATE transactions t
   SET account_id = NULL,
       due_date = d.due_date,
       occurred_on = CASE WHEN t.occurred_on = d.start_date THEN COALESCE(d.due_date, t.occurred_on)
                          ELSE t.occurred_on END
  FROM (
    SELECT x.id, c.start_date,
           -- Sem dia no cadastro, sem vencimento (LEAST ignora nulos).
           COALESCE(x.due_date, CASE WHEN r.day_of_month IS NOT NULL THEN
                    LEAST(CASE WHEN f.first >= c.start_date THEN f.first ELSE f.second END,
                          c.end_date) END) AS due_date
      FROM transactions x
      JOIN accounts a ON a.id = x.account_id AND a.kind = 'credit_card'
      JOIN cycles c ON c.id = x.cycle_id AND c.status <> 'closed'
      JOIN recurring_templates r ON r.id = x.recurring_template_id AND r.archived_at IS NULL
      CROSS JOIN LATERAL (SELECT date_trunc('month', c.start_date)::date AS month) m
      -- O dia do cadastro no mês em que o ciclo começa e no seguinte; mês curto usa o último dia.
      CROSS JOIN LATERAL (
        SELECT LEAST(m.month + r.day_of_month - 1,
                     (m.month + interval '1 month')::date - 1) AS first,
               LEAST((m.month + interval '1 month')::date + r.day_of_month - 1,
                     (m.month + interval '2 months')::date - 1) AS second
      ) f
     WHERE x.type = 'income'
  ) d
 WHERE t.id = d.id;

-- Avulsa: com vencimento, pendente; sem ele, recebida quando foi lançada (BE-071).
UPDATE transactions t
   SET account_id = NULL,
       settled_at = CASE WHEN t.due_date IS NULL THEN t.created_at END
  FROM accounts a, cycles c
 WHERE a.id = t.account_id AND a.kind = 'credit_card'
   AND c.id = t.cycle_id AND c.status <> 'closed'
   AND t.type = 'income' AND t.recurring_template_id IS NULL;

UPDATE recurring_templates r
   SET account_id = NULL
  FROM accounts a
 WHERE a.id = r.account_id AND a.kind = 'credit_card' AND r.type = 'income';

-- Down Migration

-- Só dados: não há como saber em que cartão cada receita estava.
SELECT 1;
