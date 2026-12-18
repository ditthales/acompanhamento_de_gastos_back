// Critério de "ativo" para parcelamentos e recorrentes, compartilhado por contas (BE-034) e regras
// de divisão (BE-042, BE-044). Fragmentos de `WHERE` para montar dentro das consultas.

/** `alias.` para prefixar colunas; vazio quando a consulta não usa alias. */
const col = (alias: string | undefined) => (alias ? `${alias}.` : '');

/**
 * Parcelamento **ativo** no mês `monthParam` (ex.: `$3`): não cancelado e com parcela nesse mês ou
 * depois (último mês = `first_reference_month + installments_count - 1`).
 */
export function activeInstallmentPlansWhere(monthParam: string, alias?: string): string {
  const c = col(alias);
  return `${c}cancelled_at IS NULL
          AND (${c}first_reference_month + (${c}installments_count - 1) * interval '1 month')::date
              >= ${monthParam}`;
}

/**
 * Recorrente **ativo** no mês `monthParam` (ex.: `$3`): não arquivado e sem fim, ou com fim nesse
 * mês ou depois.
 */
export function activeRecurringWhere(monthParam: string, alias?: string): string {
  const c = col(alias);
  return `${c}archived_at IS NULL
          AND (${c}ends_on_month IS NULL OR ${c}ends_on_month >= ${monthParam})`;
}
