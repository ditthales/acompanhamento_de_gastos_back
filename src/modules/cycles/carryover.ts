// Passagem do saldo de uma pessoa de um ciclo para o seguinte (BE-113). É o único arquivo que grava
// em `balance_carryovers`: fechar, reabrir, abrir e criar ciclo chamam estas funções.
import type { Tx } from '../../db/tx.js';
import { businessRule } from '../../lib/errors.js';
import type { IsoDate } from '../../lib/dates.js';
import type { CycleCarryoverBody } from './schemas.js';

/** Ciclo de destino, como a resposta o mostra. */
export interface CarryTarget {
  id: string;
  label: string;
}

/**
 * Serializa as mudanças de estado dos ciclos do workspace (criar, abrir, fechar e reabrir) até o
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
 * quem lança nele (`assertCycleWritable` também usa `FOR SHARE`).
 */
export async function carryTarget(
  tx: Tx,
  workspaceId: string,
  referenceMonth: IsoDate,
): Promise<CarryTarget | undefined> {
  const { rows } = await tx.query<CarryTarget>(
    `SELECT id, label FROM cycles
      WHERE workspace_id = $1 AND reference_month > $2::date AND status <> 'closed'
      ORDER BY reference_month LIMIT 1
        FOR SHARE`,
    [workspaceId, referenceMonth],
  );
  return rows[0];
}

/** Saldos ≠ 0 do ciclo, que passam (ou passariam) para `to`; `null` = ainda não há destino. */
export async function pendingCarryovers(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  to: CarryTarget | null,
): Promise<CycleCarryoverBody[]> {
  const { rows } = await tx.query<{ person_id: string; label: string; amount_cents: number }>(
    `SELECT b.person_id, p.name AS label, b.balance_cents::int8 AS amount_cents
       FROM person_cycle_balances b
       JOIN people p ON p.workspace_id = b.workspace_id AND p.id = b.person_id
      WHERE b.workspace_id = $1 AND b.cycle_id = $2 AND b.balance_cents <> 0
      ORDER BY lower(p.name), p.id`,
    [workspaceId, cycleId],
  );
  return rows.map((r) => ({
    kind: 'person',
    ...r,
    to_cycle: to ? { id: to.id, label: to.label } : null,
  }));
}

/** O que já passou deste ciclo para outro. */
export async function recordedCarryovers(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<CycleCarryoverBody[]> {
  const { rows } = await tx.query<{
    person_id: string;
    label: string;
    amount_cents: number;
    to_id: string;
    to_label: string;
  }>(
    `SELECT k.person_id, p.name AS label, k.amount_cents::int8 AS amount_cents,
            c.id AS to_id, c.label AS to_label
       FROM balance_carryovers k
       JOIN people p ON p.workspace_id = k.workspace_id AND p.id = k.person_id
       JOIN cycles c ON c.workspace_id = k.workspace_id AND c.id = k.to_cycle_id
      WHERE k.workspace_id = $1 AND k.from_cycle_id = $2
      ORDER BY lower(p.name), p.id`,
    [workspaceId, cycleId],
  );
  return rows.map(({ to_id, to_label, ...r }) => ({
    kind: 'person',
    ...r,
    to_cycle: { id: to_id, label: to_label },
  }));
}

/** Passa os saldos ≠ 0 de `fromId` para `toId`. */
export async function carryOut(
  tx: Tx,
  workspaceId: string,
  fromId: string,
  toId: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO balance_carryovers (workspace_id, person_id, from_cycle_id, to_cycle_id,
                                     amount_cents)
     SELECT workspace_id, person_id, cycle_id, $3, balance_cents
       FROM person_cycle_balances
      WHERE workspace_id = $1 AND cycle_id = $2 AND balance_cents <> 0`,
    [workspaceId, fromId, toId],
  );
}

/**
 * Ciclo novo: recebe os saldos ≠ 0 dos ciclos fechados anteriores que ainda não passaram para
 * frente (na hora de fechar, não havia destino). Se o ciclo novo é anterior a um já fechado, não
 * faz nada: está completando o histórico.
 */
export async function carryIntoNew(
  tx: Tx,
  workspaceId: string,
  to: { id: string; reference_month: IsoDate },
): Promise<void> {
  await tx.query(
    `INSERT INTO balance_carryovers (workspace_id, person_id, from_cycle_id, to_cycle_id,
                                     amount_cents)
     SELECT b.workspace_id, b.person_id, b.cycle_id, $2, b.balance_cents
       FROM person_cycle_balances b
       JOIN cycles c ON c.workspace_id = b.workspace_id AND c.id = b.cycle_id
      WHERE b.workspace_id = $1 AND b.balance_cents <> 0
        AND c.status = 'closed' AND c.reference_month < $3::date
        AND NOT EXISTS (SELECT 1 FROM balance_carryovers k
                         WHERE k.from_cycle_id = b.cycle_id AND k.person_id = b.person_id)
        AND NOT EXISTS (SELECT 1 FROM cycles later
                         WHERE later.workspace_id = $1 AND later.status = 'closed'
                           AND later.reference_month > $3::date)`,
    [workspaceId, to.id, to.reference_month],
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
