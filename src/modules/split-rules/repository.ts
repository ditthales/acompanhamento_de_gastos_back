// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { SplitMethodValue } from './schemas.js';

/** Participante como sai do `json_agg` (`numeric` vira número JSON). */
export interface ParticipantRow {
  person_id: string;
  person_name: string;
  is_self: boolean;
  percent: number | null;
  income_cents: number | null;
  ratio: number | null;
}

export interface SplitRuleRow {
  id: string;
  name: string;
  method: SplitMethodValue;
  archived_at: Date | null;
  participants: ParticipantRow[];
}

/**
 * Leitura de regras com participantes, pessoas e `split_rule_ratios` numa consulta só (sem N+1).
 * Participantes: "eu" primeiro, depois por nome. `$1` = workspace, `$2` = incluir arquivadas;
 * `extra` acrescenta condições ao `WHERE` (ex.: `AND r.id = $3`).
 */
function selectRules(extra = '') {
  return `SELECT r.id, r.name, r.method, r.archived_at,
                 COALESCE(json_agg(json_build_object(
                   'person_id', p.id, 'person_name', p.name, 'is_self', p.is_self,
                   'percent', sp.percent, 'income_cents', sp.income_cents, 'ratio', rr.ratio
                 ) ORDER BY p.is_self DESC, lower(p.name), p.id)
                   FILTER (WHERE p.id IS NOT NULL), '[]') AS participants
            FROM split_rules r
            LEFT JOIN split_rule_participants sp
                   ON sp.workspace_id = r.workspace_id AND sp.split_rule_id = r.id
            LEFT JOIN people p ON p.workspace_id = sp.workspace_id AND p.id = sp.person_id
            LEFT JOIN LATERAL split_rule_ratios(r.id) rr ON rr.person_id = sp.person_id
           WHERE r.workspace_id = $1 AND ($2::boolean OR r.archived_at IS NULL) ${extra}
           GROUP BY r.id
           ORDER BY lower(r.name), r.id`;
}

/** `GET {ws}/split-rules` (BE-040): regras do workspace por nome, sem diferenciar maiúsculas. */
export async function listRules(
  tx: Tx,
  workspaceId: string,
  includeArchived: boolean,
): Promise<SplitRuleRow[]> {
  const { rows } = await tx.query<SplitRuleRow>(selectRules(), [workspaceId, includeArchived]);
  return rows;
}

/**
 * Uma regra do workspace, arquivada ou não, no mesmo formato da lista. `undefined` se não existe
 * ou é de outro workspace. Reusada por BE-042, BE-043 e BE-045.
 */
export async function findRule(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
): Promise<SplitRuleRow | undefined> {
  const { rows } = await tx.query<SplitRuleRow>(selectRules('AND r.id = $3'), [
    workspaceId,
    true,
    ruleId,
  ]);
  return rows[0];
}
