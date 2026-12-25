// Passagem do saldo de uma pessoa (BE-113) e do resto de uma fatura paga em parte (BE-117) de um
// ciclo para o seguinte. É o único arquivo que grava em `balance_carryovers`: fechar, reabrir, abrir, criar e excluir ciclo chamam estas funções.
import type { Tx } from '../../db/tx.js';
import { businessRule } from '../../lib/errors.js';
import { statementDates, type IsoDate } from '../../lib/dates.js';
import { insertStatement } from './repository.js';
import type { CycleCarryoverBody } from './schemas.js';

/** Ciclo de destino, como a resposta o mostra. */
export interface CarryTarget {
  id: string;
  label: string;
}

/**
 * Serializa as mudanças de estado dos ciclos do workspace (criar, abrir, fechar, reabrir e excluir) até o
 * fim da transação. Assim, o destino escolhido não fecha no meio do caminho e duas chamadas não
 * travam os mesmos ciclos em ordens diferentes.
 */
export async function lockCycleTransitions(tx: Tx, workspaceId: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('cycles:' || $1::text, 0))`, [
    workspaceId,
  ]);
}

/**
 * Destino da passagem: o primeiro ciclo **não fechado** depois de `referenceMonth`. Com
 * `FOR SHARE`, que basta para ele não fechar (o fechamento usa `FOR UPDATE`) e não disputa com
 * quem lança nele (`assertCycleWritable` também usa `FOR SHARE`). `exceptId`: ciclo que está saindo.
 */
export async function carryTarget(
  tx: Tx,
  workspaceId: string,
  referenceMonth: IsoDate,
  exceptId: string | null = null,
): Promise<CarryTarget | undefined> {
  const { rows } = await tx.query<CarryTarget>(
    `SELECT id, label FROM cycles
      WHERE workspace_id = $1 AND reference_month > $2::date AND status <> 'closed'
        AND id IS DISTINCT FROM $3::uuid
      ORDER BY reference_month LIMIT 1
        FOR SHARE`,
    [workspaceId, referenceMonth, exceptId],
  );
  return rows[0];
}

/** O que passa: o saldo de uma pessoa ou o resto da fatura de um cartão, e quem é. */
interface CarryoverRow {
  person_id: string | null;
  account_id: string | null;
  label: string;
  amount_cents: number;
}

const toCarryover = (
  { person_id, account_id, label, amount_cents }: CarryoverRow,
  to: CarryTarget | null,
): CycleCarryoverBody => ({
  ...(person_id ? { kind: 'person', person_id } : { kind: 'statement', account_id: account_id! }),
  label,
  amount_cents,
  to_cycle: to ? { id: to.id, label: to.label } : null,
});

/**
 * O que passa (ou passaria) do ciclo para `to`; `null` = ainda não há destino. Pessoas com saldo
 * ≠ 0 e, depois, faturas **pagas em parte**. Fatura sem pagamento registrado não passa: ela costuma
 * vencer depois do fim do ciclo, e levar o valor inteiro dobraria a seguinte.
 */
export async function pendingCarryovers(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  to: CarryTarget | null,
): Promise<CycleCarryoverBody[]> {
  const { rows } = await tx.query<CarryoverRow>(
    `SELECT person_id, account_id, label, amount_cents
       FROM (SELECT b.person_id, NULL::uuid AS account_id, p.name AS label,
                    b.balance_cents::int8 AS amount_cents
               FROM person_cycle_balances b
               JOIN people p ON p.workspace_id = b.workspace_id AND p.id = b.person_id
              WHERE b.workspace_id = $1 AND b.cycle_id = $2 AND b.balance_cents <> 0
             UNION ALL
             SELECT NULL, s.account_id, s.label, s.pending_cents
               FROM statement_totals s
              WHERE s.workspace_id = $1 AND s.cycle_id = $2 AND s.status = 'partial') x
      ORDER BY account_id IS NOT NULL, lower(label), person_id, account_id`,
    [workspaceId, cycleId],
  );
  return rows.map((r) => toCarryover(r, to));
}

/** O que já passou deste ciclo para outro, na mesma ordem. */
export async function recordedCarryovers(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleCarryoverBody[]> {
  const { rows } = await tx.query<CarryoverRow & { to_id: string; to_label: string }>(
    `SELECT k.person_id, k.account_id, COALESCE(p.name, a.name) AS label,
            k.amount_cents::int8 AS amount_cents, c.id AS to_id, c.label AS to_label
       FROM balance_carryovers k
       LEFT JOIN people p ON p.workspace_id = k.workspace_id AND p.id = k.person_id
       LEFT JOIN accounts a ON a.workspace_id = k.workspace_id AND a.id = k.account_id
       JOIN cycles c ON c.workspace_id = k.workspace_id AND c.id = k.to_cycle_id
      WHERE k.workspace_id = $1 AND k.from_cycle_id = $2
      ORDER BY k.account_id IS NOT NULL, lower(COALESCE(p.name, a.name)), k.person_id, k.account_id`,
    [workspaceId, cycleId],
  );
  return rows.map((r) => toCarryover(r, { id: r.to_id, label: r.to_label }));
}

/**
 * Passa para `toId` o que resta dos ciclos `fromIds`: saldos ≠ 0 de pessoas e restos de faturas
 * pagas em parte. O que já passou não conta de novo: o saldo e o resto na origem ficam em 0.
 */
export async function carryOut(
  tx: Tx,
  workspaceId: string,
  fromIds: string[],
  toId: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO balance_carryovers (workspace_id, person_id, from_cycle_id, to_cycle_id,
                                     amount_cents)
     SELECT workspace_id, person_id, cycle_id, $3, balance_cents
       FROM person_cycle_balances
      WHERE workspace_id = $1 AND cycle_id = ANY($2::uuid[]) AND balance_cents <> 0`,
    [workspaceId, fromIds, toId],
  );
  await ensureStatements(tx, workspaceId, fromIds, toId);
  await tx.query(
    `INSERT INTO balance_carryovers (workspace_id, account_id, from_cycle_id, to_cycle_id,
                                     amount_cents)
     SELECT workspace_id, account_id, cycle_id, $3, pending_cents
       FROM statement_totals
      WHERE workspace_id = $1 AND cycle_id = ANY($2::uuid[]) AND status = 'partial'`,
    [workspaceId, fromIds, toId],
  );
}

/** Cria em `toId` a fatura dos cartões que têm resto a receber e nenhuma lá (cartão arquivado). */
async function ensureStatements(
  tx: Tx,
  workspaceId: string,
  fromIds: string[],
  toId: string,
): Promise<void> {
  const { rows } = await tx.query<{
    id: string;
    closing_day: number | null;
    due_day: number | null;
    start_date: IsoDate;
    end_date: IsoDate;
  }>(
    `SELECT DISTINCT a.id, a.closing_day, a.due_day, c.start_date, c.end_date
       FROM statement_totals s
       JOIN accounts a ON a.workspace_id = s.workspace_id AND a.id = s.account_id
       JOIN cycles c ON c.workspace_id = s.workspace_id AND c.id = $3
      WHERE s.workspace_id = $1 AND s.cycle_id = ANY($2::uuid[]) AND s.status = 'partial'
        AND NOT EXISTS (SELECT 1 FROM account_statements d
                         WHERE d.account_id = s.account_id AND d.cycle_id = $3)`,
    [workspaceId, fromIds, toId],
  );
  for (const card of rows) {
    await insertStatement(tx, workspaceId, {
      accountId: card.id,
      cycleId: toId,
      ...statementDates(card, card),
    });
  }
}

/**
 * Ciclo novo: recebe o que restou nos ciclos fechados anteriores e ainda não passou para frente
 * (na hora de fechar, não havia destino). Se o ciclo novo é anterior a um já fechado, não faz nada:
 * está completando o histórico.
 */
export async function carryIntoNew(
  tx: Tx,
  workspaceId: string,
  to: { id: string; reference_month: IsoDate },
): Promise<void> {
  const { rows } = await tx.query<{ id: string; later: boolean }>(
    `SELECT id, reference_month > $2::date AS later
       FROM cycles WHERE workspace_id = $1 AND status = 'closed'`,
    [workspaceId, to.reference_month],
  );
  if (rows.length === 0 || rows.some((c) => c.later)) return;
  await carryOut(
    tx,
    workspaceId,
    rows.map((c) => c.id),
    to.id,
  );
}

/** Quantas transferências o ciclo recebeu. */
export async function countCarriedInto(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM balance_carryovers WHERE workspace_id = $1 AND to_cycle_id = $2`,
    [workspaceId, cycleId],
  );
  return rows[0]!.n;
}

/**
 * Reabertura: apaga o que saiu do ciclo. Se foi para um ciclo que hoje está fechado, nada muda:
 * `422 BUSINESS_RULE` (`carryover_in_closed_cycle`, com o `cycle_id` a reabrir primeiro).
 */
export async function undoCarryOut(tx: Tx, workspaceId: string, cycleId: string): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT c.id
       FROM balance_carryovers k
       JOIN cycles c ON c.workspace_id = k.workspace_id AND c.id = k.to_cycle_id
      WHERE k.workspace_id = $1 AND k.from_cycle_id = $2 AND c.status = 'closed'
      ORDER BY c.reference_month DESC LIMIT 1`,
    [workspaceId, cycleId],
  );
  if (rows[0]) throw businessRule('carryover_in_closed_cycle', { cycle_id: rows[0].id });
  await tx.query('DELETE FROM balance_carryovers WHERE workspace_id = $1 AND from_cycle_id = $2', [
    workspaceId,
    cycleId,
  ]);
}

/**
 * Exclusão do ciclo de destino (BE-179): o que ele tinha recebido passa para o próximo ciclo não
 * fechado depois de cada origem. Sem nenhum, volta para a origem e passa quando um ciclo for criado.
 */
export async function redirectCarriedInto(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<void> {
  const { rows: origins } = await tx.query<{ id: string; reference_month: IsoDate }>(
    `SELECT id, reference_month FROM cycles
      WHERE workspace_id = $1
        AND id IN (SELECT from_cycle_id FROM balance_carryovers
                    WHERE workspace_id = $1 AND to_cycle_id = $2)
      ORDER BY reference_month`,
    [workspaceId, cycleId],
  );
  await tx.query('DELETE FROM balance_carryovers WHERE workspace_id = $1 AND to_cycle_id = $2', [
    workspaceId,
    cycleId,
  ]);
  for (const origin of origins) {
    const to = await carryTarget(tx, workspaceId, origin.reference_month, cycleId);
    if (to) await carryOut(tx, workspaceId, [origin.id], to.id);
  }
}
