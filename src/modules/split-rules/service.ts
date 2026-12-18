// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { listRules, type SplitRuleRow } from './repository.js';
import type { ListSplitRulesInput, SplitRuleBody, SplitRuleListBody } from './schemas.js';

/** Arredonda a proporção a 6 casas: só exibição; o cálculo das partes é em BE-045. */
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * Linha do banco → `SplitRule` da API (`archived_at` em ISO 8601, `ratio` com 6 casas). Regra por
 * renda com todas as rendas zero não tem proporção (`NULLIF` no banco): vira `0`.
 */
export function toSplitRule(row: SplitRuleRow): SplitRuleBody {
  return {
    id: row.id,
    name: row.name,
    method: row.method,
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
    participants: row.participants.map((p) => ({
      person_id: p.person_id,
      person_name: p.person_name,
      is_self: p.is_self,
      percent: p.percent,
      income_cents: p.income_cents,
      ratio: round6(p.ratio ?? 0),
    })),
  };
}

/** `GET {ws}/split-rules` (BE-040): regras com participantes e proporções. */
export async function listSplitRules(
  tx: Tx,
  workspaceId: string,
  query: ListSplitRulesInput,
): Promise<SplitRuleListBody> {
  const rows = await listRules(tx, workspaceId, query.include_archived);
  return { items: rows.map(toSplitRule) };
}
