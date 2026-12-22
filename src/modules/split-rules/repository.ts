// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import { activeInstallmentPlansWhere, activeRecurringWhere } from '../shared/active.js';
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

/** O que a validação precisa saber de cada pessoa citada numa regra. */
export interface PersonRefRow {
  id: string;
  is_self: boolean;
  archived: boolean;
}

/**
 * Pessoas do workspace entre `personIds`, travadas com `FOR SHARE` até o fim da transação, para
 * ninguém arquivá-las no meio da gravação. As que não existem (ou são de outro workspace) ficam
 * de fora.
 */
export async function findPeople(
  tx: Tx,
  workspaceId: string,
  personIds: string[],
): Promise<PersonRefRow[]> {
  const { rows } = await tx.query<PersonRefRow>(
    `SELECT id, is_self, archived_at IS NOT NULL AS archived
       FROM people
      WHERE workspace_id = $1 AND id = ANY($2::uuid[])
        FOR SHARE`,
    [workspaceId, personIds],
  );
  return rows;
}

/** Participante já normalizado para gravar (campo de outro método vira `null`). */
export interface ParticipantToSave {
  person_id: string;
  percent: number | null;
  income_cents: number | null;
}

/**
 * `POST {ws}/split-rules` (BE-041): grava a regra (`id` do cliente ou gerado) e devolve o `id`.
 * `id` repetido lança `23505 split_rules_pkey` (`409 DUPLICATE_ID`).
 */
export async function insertRule(
  tx: Tx,
  workspaceId: string,
  rule: { id?: string | undefined; name: string; method: SplitMethodValue },
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO split_rules (id, workspace_id, name, method)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4)
     RETURNING id`,
    [rule.id ?? null, workspaceId, rule.name, rule.method],
  );
  return rows[0]!.id;
}

/** Grava os participantes da regra numa instrução só (BE-041; o `PATCH` de BE-043 reusa). */
export async function insertParticipants(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
  participants: ParticipantToSave[],
): Promise<void> {
  await tx.query(
    `INSERT INTO split_rule_participants
       (workspace_id, split_rule_id, person_id, percent, income_cents)
     SELECT $1, $2, x.person_id, x.percent, x.income_cents
       FROM jsonb_to_recordset($3::jsonb) AS x(person_id uuid, percent numeric, income_cents bigint)`,
    [workspaceId, ruleId, JSON.stringify(participants)],
  );
}

/** Quantos parcelamentos e recorrentes **ativos** usam a regra (BE-042). */
export interface RuleUsageRow {
  installment_plans: number;
  recurring_templates: number;
}

/**
 * Uso da regra no mês `month` (o de `currentReferenceMonth`), com o mesmo critério de "ativo" do
 * arquivamento de contas (BE-034): `src/modules/shared/active.ts`.
 */
export async function ruleUsage(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
  month: string,
): Promise<RuleUsageRow> {
  const { rows } = await tx.query<RuleUsageRow>(
    `SELECT
       (SELECT count(*)::int FROM installment_plans p
         WHERE p.workspace_id = $1 AND p.split_rule_id = $2
           AND ${activeInstallmentPlansWhere('$3', 'p')}) AS installment_plans,
       (SELECT count(*)::int FROM recurring_templates t
         WHERE t.workspace_id = $1 AND t.split_rule_id = $2
           AND ${activeRecurringWhere('$3', 't')}) AS recurring_templates`,
    [workspaceId, ruleId, month],
  );
  return rows[0]!;
}

/**
 * Trava a regra com `FOR UPDATE` até o fim da transação (BE-043, BE-044): dois `PATCH`/`DELETE`
 * na mesma regra não se intercalam. Devolve o método e o `archived_at` atuais, ou `undefined` se
 * não existe no workspace.
 */
export async function lockRule(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
): Promise<{ method: SplitMethodValue; archived_at: Date | null } | undefined> {
  const { rows } = await tx.query<{ method: SplitMethodValue; archived_at: Date | null }>(
    `SELECT method, archived_at FROM split_rules WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, ruleId],
  );
  return rows[0];
}

/** Troca nome e método e desarquiva, conforme o que vier (BE-043). Nada enviado, nada muda. */
export async function updateRule(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
  fields: { name?: string | undefined; method?: SplitMethodValue | undefined; unarchive: boolean },
): Promise<void> {
  const patch = buildPatch(
    {
      name: fields.name,
      method: fields.method,
      archived_at: fields.unarchive ? null : undefined,
    },
    3,
  );
  if (!patch) return;
  await tx.query(`UPDATE split_rules SET ${patch.set} WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    ruleId,
    ...patch.values,
  ]);
}

/** Apaga os participantes da regra, antes de gravar a lista nova (BE-043). */
export async function deleteParticipants(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
): Promise<void> {
  await tx.query(
    `DELETE FROM split_rule_participants WHERE workspace_id = $1 AND split_rule_id = $2`,
    [workspaceId, ruleId],
  );
}

/**
 * Lançamentos não excluídos da regra em ciclos `open` e `planned`, travados com `FOR UPDATE`, para
 * recalcular as partes (BE-043). Os de ciclos `closed` ficam de fora: o histórico não muda.
 */
export async function transactionsToReapply(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
): Promise<{ id: string; amount_cents: number; paid_by_person_id: string | null }[]> {
  const { rows } = await tx.query<{
    id: string;
    amount_cents: string;
    paid_by_person_id: string | null;
  }>(
    `SELECT t.id, t.amount_cents, t.paid_by_person_id
       FROM transactions t
       JOIN cycles c ON c.workspace_id = t.workspace_id AND c.id = t.cycle_id
      WHERE t.workspace_id = $1 AND t.split_rule_id = $2 AND t.deleted_at IS NULL
        AND c.status IN ('open', 'planned')
      ORDER BY t.id
        FOR UPDATE OF t`,
    [workspaceId, ruleId],
  );
  return rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));
}

/**
 * Ids dos parcelamentos **ativos** no mês `month` que usam a regra (critério de
 * `shared/active.ts`). Bloqueiam o arquivamento (BE-044).
 */
export async function activeInstallmentPlanIdsByRule(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
  month: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM installment_plans
      WHERE workspace_id = $1 AND split_rule_id = $2 AND ${activeInstallmentPlansWhere('$3')}
      ORDER BY first_reference_month, id`,
    [workspaceId, ruleId, month],
  );
  return rows.map((r) => r.id);
}

/**
 * Ids dos recorrentes **ativos** no mês `month` que usam a regra (critério de `shared/active.ts`).
 * Bloqueiam o arquivamento (BE-044).
 */
export async function activeRecurringIdsByRule(
  tx: Tx,
  workspaceId: string,
  ruleId: string,
  month: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM recurring_templates
      WHERE workspace_id = $1 AND split_rule_id = $2 AND ${activeRecurringWhere('$3')}
      ORDER BY starts_on_month, id`,
    [workspaceId, ruleId, month],
  );
  return rows.map((r) => r.id);
}

/** Arquiva a regra (BE-044). Os lançamentos mantêm o `split_rule_id`. */
export async function archiveRule(tx: Tx, workspaceId: string, ruleId: string): Promise<void> {
  await tx.query(
    `UPDATE split_rules SET archived_at = now()
      WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`,
    [workspaceId, ruleId],
  );
}
