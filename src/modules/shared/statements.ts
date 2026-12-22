// "Pago" dos lançamentos de cartão, compartilhado por lançamentos, parcelas e recorrentes.

/**
 * `true` se a fatura `alias` está quitada: com pagamento registrado e nada faltando (BE-116). Paga
 * em parte conta como não paga. Exige o workspace em `$1`. As faturas quitadas vêm de um subselect
 * só, para somar cada fatura uma vez, e não uma vez por lançamento.
 */
export const statementPaid = (alias: string) =>
  `(${alias}.settled_at IS NOT NULL AND ${alias}.id IN (
      SELECT id FROM statement_totals WHERE workspace_id = $1 AND status = 'paid'))`;
