// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';

export interface PersonRow {
  id: string;
  name: string;
  is_self: boolean;
  notes: string | null;
  archived_at: Date | null;
}

export interface PersonWithBalanceRow extends PersonRow {
  balance_cents: number;
}

/**
 * `GET {ws}/people` (BE-023): pessoas do workspace com o saldo total de cada uma em todos os
 * ciclos (`person_cycle_balances`). "Eu" primeiro, depois por nome sem diferenciar maiúsculas e
 * por `id` para desempate estável. O `bigint` volta como `number` pelo parser de `int8` (BE-004).
 */
export async function listPeople(
  tx: Tx,
  workspaceId: string,
  includeArchived: boolean,
): Promise<PersonWithBalanceRow[]> {
  const { rows } = await tx.query<PersonWithBalanceRow>(
    `SELECT p.id, p.name, p.is_self, p.notes, p.archived_at,
            COALESCE((SELECT SUM(b.balance_cents) FROM person_cycle_balances b
                       WHERE b.person_id = p.id), 0)::bigint AS balance_cents
       FROM people p
      WHERE p.workspace_id = $1 AND ($2::boolean OR p.archived_at IS NULL)
      ORDER BY p.is_self DESC, lower(p.name), p.id`,
    [workspaceId, includeArchived],
  );
  return rows;
}

export interface InsertPersonInput {
  id?: string | undefined;
  name: string;
  notes?: string | null | undefined;
}

/**
 * `POST {ws}/people` (BE-024): cria uma pessoa (nunca "eu": `is_self` fica no padrão `false`).
 * Nome repetido entre as ativas, sem diferenciar maiúsculas, lança `23505 people_name_per_ws`
 * (`409 DUPLICATE_NAME`); `id` repetido lança `people_pkey` (`409 DUPLICATE_ID`).
 */
export async function insertPerson(
  tx: Tx,
  workspaceId: string,
  input: InsertPersonInput,
): Promise<PersonRow> {
  const { rows } = await tx.query<PersonRow>(
    `INSERT INTO people (id, workspace_id, name, notes)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4)
     RETURNING id, name, is_self, notes, archived_at`,
    [input.id ?? null, workspaceId, input.name, input.notes ?? null],
  );
  return rows[0]!;
}

/** Uma pessoa do workspace pelo `id` (arquivada ou não); `undefined` se não existe ou é de outro. */
export async function findPerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
): Promise<PersonRow | undefined> {
  const { rows } = await tx.query<PersonRow>(
    `SELECT id, name, is_self, notes, archived_at
       FROM people WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, personId],
  );
  return rows[0];
}

export interface UpdatePersonFields {
  name?: string | undefined;
  notes?: string | null | undefined;
  /** `null` desarquiva. */
  archived_at?: null | undefined;
}

/**
 * `PATCH {ws}/people/{id}` (BE-025): atualiza só as colunas enviadas (`buildPatch`). Sem nenhum
 * campo, devolve a linha atual sem `UPDATE`. `undefined` se a pessoa não existe no workspace.
 * Nome repetido entre as ativas (ao renomear ou ao desarquivar) lança `23505 people_name_per_ws`
 * (`409 DUPLICATE_NAME`).
 */
export async function updatePerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
  fields: UpdatePersonFields,
): Promise<PersonRow | undefined> {
  const patch = buildPatch({ ...fields }, 3);
  if (!patch) return findPerson(tx, workspaceId, personId);
  const { rows } = await tx.query<PersonRow>(
    `UPDATE people SET ${patch.set}
      WHERE workspace_id = $1 AND id = $2
  RETURNING id, name, is_self, notes, archived_at`,
    [workspaceId, personId, ...patch.values],
  );
  return rows[0];
}

/**
 * `DELETE {ws}/people/{id}` (BE-026): ids das regras de divisão **ativas** (não arquivadas) em que
 * a pessoa participa, em ordem estável. Bloqueiam o arquivamento (`used_in_split_rule`).
 */
export async function activeRulesUsingPerson(
  tx: Tx,
  workspaceId: string,
  personId: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT r.id
       FROM split_rules r
       JOIN split_rule_participants sp ON sp.split_rule_id = r.id
      WHERE r.workspace_id = $1 AND sp.person_id = $2 AND r.archived_at IS NULL
      ORDER BY r.created_at, r.id`,
    [workspaceId, personId],
  );
  return rows.map((r) => r.id);
}

/**
 * Saldo em aberto da pessoa: a **soma** de `balance_cents` em todos os ciclos
 * (`person_cycle_balances`), o mesmo `total_balance_cents` de BE-103. +100 num ciclo e −100 em
 * outro dá 0.
 */
export async function openBalance(tx: Tx, workspaceId: string, personId: string): Promise<number> {
  const { rows } = await tx.query<{ open_balance_cents: number }>(
    `SELECT COALESCE(SUM(balance_cents), 0)::bigint AS open_balance_cents
       FROM person_cycle_balances WHERE workspace_id = $1 AND person_id = $2`,
    [workspaceId, personId],
  );
  return rows[0]!.open_balance_cents;
}

/**
 * Saldo de cada pessoa até o ciclo aberto, sem as parcelas e contas já lançadas nos planejados
 * seguintes (BE-187). Sem ciclo aberto, até o último já começado. Quem não tem saldo fica de fora.
 */
export async function balancesUntilCurrent(
  tx: Tx,
  workspaceId: string,
): Promise<Map<string, number>> {
  const { rows } = await tx.query<{ person_id: string; balance_cents: number }>(
    `SELECT b.person_id, SUM(b.balance_cents)::int8 AS balance_cents
       FROM person_cycle_balances b
       JOIN cycles c ON c.workspace_id = b.workspace_id AND c.id = b.cycle_id
      WHERE b.workspace_id = $1
        AND c.reference_month <= (SELECT reference_month FROM cycles
                                   WHERE workspace_id = $1 AND status <> 'planned'
                                   ORDER BY status = 'open' DESC, reference_month DESC LIMIT 1)
      GROUP BY b.person_id`,
    [workspaceId],
  );
  return new Map(rows.map((r) => [r.person_id, r.balance_cents]));
}

/** Arquiva a pessoa. Idempotente: já arquivada, nada muda (mantém o `archived_at` original). */
export async function archivePerson(tx: Tx, workspaceId: string, personId: string): Promise<void> {
  await tx.query(
    `UPDATE people SET archived_at = now()
      WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`,
    [workspaceId, personId],
  );
}

/** Saldo da pessoa num ciclo, com os dados do ciclo (extrato, BE-103). */
export interface PersonCycleBalanceRow {
  cycle_id: string;
  label: string;
  reference_month: IsoDate;
  status: 'planned' | 'open' | 'closed';
  owed_cents: number;
  i_owe_cents: number;
  settled_cents: number;
  received_cents: number;
  paid_cents: number;
  carried_in_cents: number;
  carried_out_cents: number;
  balance_cents: number;
  agreed_cents: number | null;
  forecast_in_cents: number;
  deferred_cents: number;
  pending_cents: number;
}

/**
 * Extrato da pessoa (BE-103, BE-115): `person_cycle_expected` ciclo a ciclo, do mais recente para
 * o mais antigo. Sem `includeZero`, ficam de fora os ciclos com saldo 0, menos o aberto e os que têm
 * transferência ou previsão, para o caminho do dinheiro continuar visível.
 */
export async function listPersonCycleBalances(
  tx: Tx,
  workspaceId: string,
  personId: string,
  includeZero: boolean,
): Promise<PersonCycleBalanceRow[]> {
  const { rows } = await tx.query<PersonCycleBalanceRow>(
    `SELECT c.id AS cycle_id, c.label, c.reference_month, c.status::text AS status,
            b.owed_cents::int8 AS owed_cents, b.i_owe_cents::int8 AS i_owe_cents,
            b.settled_cents::int8 AS settled_cents, b.received_cents::int8 AS received_cents,
            b.paid_cents::int8 AS paid_cents, b.carried_in_cents::int8 AS carried_in_cents,
            b.carried_out_cents::int8 AS carried_out_cents, b.balance_cents::int8 AS balance_cents,
            b.agreed_cents, b.forecast_in_cents::int8 AS forecast_in_cents,
            b.deferred_cents::int8 AS deferred_cents, b.pending_cents::int8 AS pending_cents
       FROM person_cycle_expected b
       JOIN cycles c ON c.workspace_id = b.workspace_id AND c.id = b.cycle_id
      WHERE b.workspace_id = $1 AND b.person_id = $2
        AND ($3 OR b.balance_cents <> 0 OR b.carried_in_cents <> 0 OR b.carried_out_cents <> 0
             OR b.forecast_in_cents <> 0 OR c.status = 'open')
      ORDER BY c.reference_month DESC`,
    [workspaceId, personId, includeZero],
  );
  return rows;
}

/** Parte da pessoa num lançamento (não excluído) que eu paguei no ciclo (detalhe do extrato, BE-103). */
export interface PersonShareRow {
  transaction_id: string;
  description: string;
  occurred_on: IsoDate;
  amount_cents: number;
  share_cents: number;
  /** Parcela e total do plano (BE-174); nulos quando não é prestação. */
  installment_number: number | null;
  installments_count: number | null;
  /** Veio de um recorrente (BE-214). */
  is_recurring: boolean;
}

export async function listPersonCycleShares(
  tx: Tx,
  workspaceId: string,
  personId: string,
  cycleId: string,
): Promise<PersonShareRow[]> {
  const { rows } = await tx.query<PersonShareRow>(
    `SELECT t.id AS transaction_id, t.description, t.occurred_on,
            t.amount_cents::int8 AS amount_cents, sh.amount_cents::int8 AS share_cents,
            t.installment_number, p.installments_count::int AS installments_count,
            t.recurring_template_id IS NOT NULL AS is_recurring
       FROM transaction_shares sh
       JOIN transactions t ON t.id = sh.transaction_id AND t.deleted_at IS NULL
                          AND t.paid_by_person_id IS NULL
       LEFT JOIN installment_plans p ON p.id = t.installment_plan_id
      WHERE sh.workspace_id = $1 AND sh.person_id = $2 AND t.cycle_id = $3
      ORDER BY t.occurred_on, t.created_at, t.id`,
    [workspaceId, personId, cycleId],
  );
  return rows;
}

/** Lançamento (não excluído) do ciclo que a pessoa pagou, com a minha parte (BE-115). */
export interface PersonPaidTransactionRow {
  transaction_id: string;
  description: string;
  occurred_on: IsoDate;
  amount_cents: number;
  my_amount_cents: number;
}

export async function listPersonPaidTransactions(
  tx: Tx,
  workspaceId: string,
  personId: string,
  cycleId: string,
): Promise<PersonPaidTransactionRow[]> {
  const { rows } = await tx.query<PersonPaidTransactionRow>(
    `SELECT t.id AS transaction_id, t.description, t.occurred_on,
            t.amount_cents::int8 AS amount_cents,
            (t.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                         WHERE sh.transaction_id = t.id), 0))::int8
              AS my_amount_cents
       FROM transactions t
      WHERE t.workspace_id = $1 AND t.paid_by_person_id = $2 AND t.cycle_id = $3
        AND t.deleted_at IS NULL
      ORDER BY t.occurred_on, t.created_at, t.id`,
    [workspaceId, personId, cycleId],
  );
  return rows;
}

/** Receita que a pessoa me paga ou despesa que eu pago a ela, no ciclo (BE-168). */
export interface PersonEntryRow {
  transaction_id: string;
  type: 'income' | 'expense';
  description: string;
  occurred_on: IsoDate;
  due_date: IsoDate | null;
  amount_cents: number;
  is_settled: boolean;
  /** Parcela e total do plano (BE-175); nulos quando não é prestação. */
  installment_number: number | null;
  installments_count: number | null;
  /** Veio de um recorrente (BE-214). */
  is_recurring: boolean;
}

/** `person_entries` da pessoa no ciclo. `is_settled`: marcada, ou a conta do ciclo está zerada. */
export async function listPersonEntries(
  tx: Tx,
  workspaceId: string,
  personId: string,
  cycleId: string,
): Promise<PersonEntryRow[]> {
  const { rows } = await tx.query<PersonEntryRow>(
    `SELECT e.id AS transaction_id, e.type::text AS type, e.description, e.occurred_on, e.due_date,
            e.amount_cents::int8 AS amount_cents,
            e.settled_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM person_cycle_balances b
               WHERE b.workspace_id = e.workspace_id AND b.person_id = e.person_id
                 AND b.cycle_id = e.cycle_id AND b.balance_cents = 0 AND b.carried_out_cents = 0
            ) AS is_settled,
            t.installment_number, p.installments_count::int AS installments_count,
            t.recurring_template_id IS NOT NULL AS is_recurring
       FROM person_entries e
       JOIN transactions t ON t.id = e.id
       LEFT JOIN installment_plans p ON p.id = t.installment_plan_id
      WHERE e.workspace_id = $1 AND e.person_id = $2 AND e.cycle_id = $3
      ORDER BY e.occurred_on, e.created_at, e.id`,
    [workspaceId, personId, cycleId],
  );
  return rows;
}

/** Transferência de saldo da pessoa que chegou ao ciclo (`in`) ou saiu dele (`out`) (BE-115). */
export interface PersonCarryoverRow {
  direction: 'in' | 'out';
  cycle: { id: string; label: string };
  amount_cents: number;
}

export async function listPersonCarryovers(
  tx: Tx,
  workspaceId: string,
  personId: string,
  cycleId: string,
): Promise<PersonCarryoverRow[]> {
  const { rows } = await tx.query<PersonCarryoverRow>(
    `SELECT CASE WHEN k.to_cycle_id = $3 THEN 'in' ELSE 'out' END AS direction,
            json_build_object('id', c.id, 'label', c.label) AS cycle,
            k.amount_cents::int8 AS amount_cents
       FROM balance_carryovers k
       JOIN cycles c ON c.workspace_id = k.workspace_id
                    AND c.id = CASE WHEN k.to_cycle_id = $3 THEN k.from_cycle_id
                                    ELSE k.to_cycle_id END
      WHERE k.workspace_id = $1 AND k.person_id = $2 AND $3 IN (k.to_cycle_id, k.from_cycle_id)
      ORDER BY direction, c.reference_month`,
    [workspaceId, personId, cycleId],
  );
  return rows;
}

/** `true` se o ciclo existe no workspace. */
export async function cycleExists(tx: Tx, workspaceId: string, cycleId: string): Promise<boolean> {
  const { rows } = await tx.query(`SELECT 1 FROM cycles WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    cycleId,
  ]);
  return rows.length > 0;
}
