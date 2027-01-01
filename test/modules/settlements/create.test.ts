import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

interface Settlement {
  id: string;
  person_id: string;
  person_name: string;
  cycle_id: string;
  account_id: string | null;
  amount_cents: number;
  settled_on: string;
  notes: string | null;
  created_at: string;
}

interface Created {
  settlement: Settlement;
  balance_after_cents: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

interface ChecklistItem {
  item_kind: string;
  item_id: string;
  is_settled: boolean;
  amount_cents: number;
}

/** Hoje (`YYYY-MM-DD`) no fuso `tz`. */
const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

describe('POST {ws}/settlements (BE-101)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Grava a parte de `personId` num lançamento novo do ciclo (o que ela deve). */
  const owe = async (
    ws: { id: string },
    cycle: { id: string; start_date: string },
    personId: string,
    cents: number,
    opts: { deleted?: boolean } = {},
  ) => {
    const t = await makeTransaction(ws, {
      cycle,
      amount_cents: cents * 2,
      deleted: opts.deleted ?? false,
    });
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [ws.id, t.id, personId, cents],
    );
    return t;
  };

  /**
   * Ciclos nov-26 (fechado) e dez-26 (aberto). A Parceira deve R$ 682,10 em dez. Mãe sem nada.
   * Conta Itaú e uma arquivada. Pai arquivado.
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const itau = await makeAccount(ws, { name: 'Itaú' });
    const oldAccount = await makeAccount(ws, { name: 'Antiga', archived: true });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const pai = await makePerson(ws, { name: 'Pai', archived: true });
    const me = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        ws.id,
      ])
    ).rows[0]!;
    await owe(ws, dec, parceira.id, 68210);
    return { ana, ws, nov, dec, itau, oldAccount, parceira, mae, pai, me };
  };

  const post = async (user: { id: string }, wsId: string, body: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${wsId}/settlements`,
      headers: await login(user),
      payload: body as Record<string, unknown>,
    });

  const balance = async (personId: string, cycleId: string) =>
    Number(
      (
        await asOwner<{ balance_cents: string }>(
          `SELECT balance_cents FROM person_cycle_balances WHERE person_id = $1 AND cycle_id = $2`,
          [personId, cycleId],
        )
      ).rows[0]?.balance_cents ?? 0,
    );

  it('valor fixo: 201, Location, objeto Acerto e balance_after_cents = saldo − valor', async () => {
    const { ana, ws, dec, itau, parceira } = await setup();
    const res = await post(ana, ws.id, {
      person_id: parceira.id,
      cycle_id: dec.id,
      amount_cents: 20000,
      settled_on: '2026-12-14',
      account_id: itau.id,
      notes: 'Pix',
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<Created>();
    expect(res.headers.location).toBe(`/v1/workspaces/${ws.id}/settlements/${body.settlement.id}`);
    expect(body.balance_after_cents).toBe(48210);
    const { id, created_at, ...rest } = body.settlement;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(rest).toEqual({
      person_id: parceira.id,
      person_name: 'Parceira',
      cycle_id: dec.id,
      account_id: itau.id,
      amount_cents: 20000,
      settled_on: '2026-12-14',
      notes: 'Pix',
    });
    expect(await balance(parceira.id, dec.id)).toBe(48210);
  });

  it('valor negativo (eu paguei a ela) aumenta o saldo', async () => {
    const { ana, ws, dec, mae } = await setup();
    const res = await post(ana, ws.id, {
      person_id: mae.id,
      cycle_id: dec.id,
      amount_cents: -5000,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<Created>().balance_after_cents).toBe(5000);
    expect(res.json<Created>().settlement.account_id).toBeNull();
    expect(res.json<Created>().settlement.notes).toBeNull();
  });

  it('settle_balance usa o saldo, zera e o item a receber do checklist fica pago', async () => {
    const { ana, ws, dec, parceira } = await setup();
    await post(ana, ws.id, { person_id: parceira.id, cycle_id: dec.id, amount_cents: 20000 });

    const res = await post(ana, ws.id, {
      person_id: parceira.id,
      cycle_id: dec.id,
      settle_balance: true,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<Created>().settlement.amount_cents).toBe(48210);
    expect(res.json<Created>().balance_after_cents).toBe(0);

    const checklist = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ws.id}/cycles/${dec.id}/checklist`,
      headers: await login(ana),
    });
    const incomes = checklist.json<{ incomes: ChecklistItem[] }>().incomes;
    expect(incomes.find((i) => i.item_id === parceira.id)).toMatchObject({
      item_kind: 'receivable',
      is_settled: true,
    });
  });

  it('settle_balance com saldo negativo registra o pagamento que eu devo', async () => {
    const { ana, ws, dec, mae } = await setup();
    await post(ana, ws.id, { person_id: mae.id, cycle_id: dec.id, amount_cents: 3000 });
    const res = await post(ana, ws.id, {
      person_id: mae.id,
      cycle_id: dec.id,
      settle_balance: true,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<Created>().settlement.amount_cents).toBe(-3000);
    expect(res.json<Created>().balance_after_cents).toBe(0);
  });

  it('settle_balance com saldo zero → 422 nothing_to_settle', async () => {
    const { ana, ws, dec, mae } = await setup();
    const res = await post(ana, ws.id, {
      person_id: mae.id,
      cycle_id: dec.id,
      settle_balance: true,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ issue: 'nothing_to_settle' }],
    });
  });

  it('lançamento excluído não conta no saldo usado por settle_balance', async () => {
    const { ana, ws, dec, mae } = await setup();
    await owe(ws, dec, mae.id, 1000, { deleted: true });
    await owe(ws, dec, mae.id, 2500);
    const res = await post(ana, ws.id, {
      person_id: mae.id,
      cycle_id: dec.id,
      settle_balance: true,
    });
    expect(res.json<Created>().settlement.amount_cents).toBe(2500);
  });

  it('acerto maior que o saldo → 201 com balance_after_cents negativo', async () => {
    const { ana, ws, dec, parceira } = await setup();
    const res = await post(ana, ws.id, {
      person_id: parceira.id,
      cycle_id: dec.id,
      amount_cents: 70000,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<Created>().balance_after_cents).toBe(-1790);
  });

  it('pessoa "eu" → 422 self_person', async () => {
    const { ana, ws, dec, me } = await setup();
    const res = await post(ana, ws.id, { person_id: me.id, cycle_id: dec.id, amount_cents: 100 });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ field: 'person_id', issue: 'self_person' }],
    });
  });

  it('pessoa arquivada → 422 person_archived', async () => {
    const { ana, ws, dec, pai } = await setup();
    const res = await post(ana, ws.id, { person_id: pai.id, cycle_id: dec.id, amount_cents: 100 });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'person_id', issue: 'person_archived' },
    ]);
  });

  it('pessoa, ciclo ou conta que não existem no workspace → 422 INVALID_REFERENCE', async () => {
    const { ana, ws, dec, parceira } = await setup();
    const other = await makeRegisteredUser();
    const stranger = await makePerson({ id: other.workspaceId }, { name: 'Estranho' });

    for (const [body, field] of [
      [{ person_id: stranger.id, cycle_id: dec.id }, 'person_id'],
      [{ person_id: parceira.id, cycle_id: randomUUID() }, 'cycle_id'],
      [{ person_id: parceira.id, cycle_id: dec.id, account_id: randomUUID() }, 'account_id'],
    ] as const) {
      const res = await post(ana, ws.id, { ...body, amount_cents: 100 });
      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'INVALID_REFERENCE',
        details: [{ field, issue: 'not_found' }],
      });
    }
  });

  it('conta arquivada → 422 archived_reference', async () => {
    const { ana, ws, dec, parceira, oldAccount } = await setup();
    const res = await post(ana, ws.id, {
      person_id: parceira.id,
      cycle_id: dec.id,
      amount_cents: 100,
      account_id: oldAccount.id,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'account_id', issue: 'archived_reference' },
    ]);
  });

  it('ciclo fechado → 409 CYCLE_CLOSED e nada é gravado', async () => {
    const { ana, ws, nov, parceira } = await setup();
    const res = await post(ana, ws.id, {
      person_id: parceira.id,
      cycle_id: nov.id,
      amount_cents: 100,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
    const { rows } = await asOwner('SELECT 1 FROM settlements');
    expect(rows).toHaveLength(0);
  });

  it('amount_cents e settle_balance juntos, nenhum dos dois, ou valor 0 → 400', async () => {
    const { ana, ws, dec, parceira } = await setup();
    const base = { person_id: parceira.id, cycle_id: dec.id };
    for (const body of [
      { ...base, amount_cents: 100, settle_balance: true },
      base,
      { ...base, amount_cents: 0 },
      { ...base, settle_balance: false },
      { ...base, amount_cents: 1.5 },
      { ...base, amount_cents: 100, notes: 'x'.repeat(501) },
      { ...base, amount_cents: 100, settled_on: '2026-02-30' },
      { ...base, amount_cents: 100, extra: 1 },
      { cycle_id: dec.id, amount_cents: 100 },
    ]) {
      const res = await post(ana, ws.id, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('settled_on padrão é hoje no fuso do usuário', async () => {
    const { ana, ws, dec, parceira } = await setup();
    // Kiritimati (UTC+14) e Pago Pago (UTC−11) estão sempre em dias diferentes.
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      await asOwner('UPDATE users SET timezone = $2 WHERE id = $1', [ana.id, tz]);
      const res = await post(ana, ws.id, {
        person_id: parceira.id,
        cycle_id: dec.id,
        amount_cents: 100,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json<Created>().settlement.settled_on).toBe(todayIn(tz));
    }
  });

  it('id do cliente é usado; repetido → 409 DUPLICATE_ID', async () => {
    const { ana, ws, dec, parceira } = await setup();
    const id = randomUUID();
    const body = { id, person_id: parceira.id, cycle_id: dec.id, amount_cents: 100 };
    const first = await post(ana, ws.id, body);
    expect(first.statusCode).toBe(201);
    expect(first.json<Created>().settlement.id).toBe(id);
    const again = await post(ana, ws.id, body);
    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().error.code).toBe('DUPLICATE_ID');
  });

  it('viewer → 403; editor → 201', async () => {
    const { ws, dec, parceira } = await setup();
    const viewer = await makeUser();
    const editor = await makeUser();
    await addMember(ws, viewer, 'viewer');
    await addMember(ws, editor, 'editor');
    const body = { person_id: parceira.id, cycle_id: dec.id, amount_cents: 100 };
    expect((await post(viewer, ws.id, body)).statusCode).toBe(403);
    expect((await post(editor, ws.id, body)).statusCode).toBe(201);
  });
});
