import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import { addMember, makeCycle, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface Statement {
  id: string;
  account_id: string;
  closing_date: string | null;
  due_date: string | null;
  custom_dates: boolean;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('PATCH {ws}/statements/{id} (BE-157)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const call = async (
    user: { id: string },
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    payload?: object,
  ) => app.inject({ method, url, headers: await login(user), ...(payload ? { payload } : {}) });

  /** Ciclos do salário de dezembro (28/12 a 27/01) e janeiro, com um cartão que fecha 28 e vence 5. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const base = `/v1/workspaces/${ana.workspaceId}`;
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-28',
      end_date: '2027-01-27',
      status: 'open',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-28', end_date: '2027-02-27' });
    const card = (
      await call(ana, 'POST', `${base}/accounts`, {
        name: 'Inter',
        kind: 'credit_card',
        closing_day: 28,
        due_day: 5,
      })
    ).json<{ id: string }>();
    const statement = async (cycleId: string) =>
      (await call(ana, 'GET', `${base}/cycles/${cycleId}/statements`)).json<{
        items: Statement[];
      }>().items[0]!;
    const patch = async (body: object, id?: string) =>
      call(ana, 'PATCH', `${base}/statements/${id ?? (await statement(dec.id)).id}`, body);
    return { ana, base, ws, dec, jan, card, statement, patch };
  };

  it('ajusta as duas datas só neste ciclo', async () => {
    const { dec, jan, statement, patch } = await setup();
    const next = await statement(jan.id);
    expect(await statement(dec.id)).toMatchObject({ custom_dates: false });

    const res = await patch({ closing_date: '2026-12-29', due_date: '2027-01-06' });

    expect(res.statusCode).toBe(200);
    const want = { closing_date: '2026-12-29', due_date: '2027-01-06', custom_dates: true };
    expect(res.json<Statement>()).toMatchObject(want);
    expect(await statement(dec.id)).toMatchObject(want);
    expect(await statement(jan.id)).toEqual(next);
  });

  it('só o vencimento: o fechamento fica; pode passar do fim do ciclo', async () => {
    const { patch } = await setup();

    const res = await patch({ due_date: '2027-01-29' });

    expect(res.json<Statement>()).toMatchObject({
      closing_date: '2026-12-28',
      due_date: '2027-01-29',
      custom_dates: true,
    });
  });

  it('o checklist mostra o vencimento ajustado', async () => {
    const { ana, base, dec, patch } = await setup();

    await patch({ due_date: '2027-01-06' });

    const list = (await call(ana, 'GET', `${base}/cycles/${dec.id}/checklist`)).json<{
      expenses: { due_date: string }[];
    }>();
    expect(list.expenses.map((e) => e.due_date)).toEqual(['2027-01-06']);
  });

  it('vencimento no dia do fechamento ou antes: 400 em due_date', async () => {
    const { patch } = await setup();

    for (const body of [
      { due_date: '2026-12-28' },
      { closing_date: '2027-01-05' },
      { closing_date: '2027-01-10', due_date: '2027-01-09' },
    ]) {
      const res = await patch(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json<ErrorBody>().error.details).toEqual([
        { field: 'due_date', issue: 'must be after closing_date' },
      ]);
    }
  });

  it('validação: data inválida, custom_dates true ou junto com data, campo extra', async () => {
    const { patch } = await setup();

    for (const body of [
      { due_date: '2027-02-30' },
      { due_date: null },
      { custom_dates: true },
      { custom_dates: false, due_date: '2027-01-06' },
      { settled_at: null },
    ]) {
      const res = await patch(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('{} devolve a fatura como está, sem marcar ajuste', async () => {
    const { patch } = await setup();

    const res = await patch({});

    expect(res.statusCode).toBe(200);
    expect(res.json<Statement>()).toMatchObject({ due_date: '2027-01-05', custom_dates: false });
  });

  it('mudar os dias do cartão preserva a fatura ajustada e atualiza as outras', async () => {
    const { ana, base, dec, jan, card, statement, patch } = await setup();
    await patch({ due_date: '2027-01-06' });

    await call(ana, 'PATCH', `${base}/accounts/${card.id}`, { due_day: 8 });

    expect(await statement(dec.id)).toMatchObject({ due_date: '2027-01-06', custom_dates: true });
    expect(await statement(jan.id)).toMatchObject({ due_date: '2027-02-08', custom_dates: false });
  });

  it('mudar as datas do ciclo preserva a fatura ajustada', async () => {
    const { ana, base, dec, statement, patch } = await setup();
    await patch({ due_date: '2027-01-06' });

    const res = await call(ana, 'PATCH', `${base}/cycles/${dec.id}`, { start_date: '2026-12-01' });

    expect(res.json<{ due_dates_updated: number }>().due_dates_updated).toBe(0);
    expect(await statement(dec.id)).toMatchObject({ due_date: '2027-01-06' });
  });

  it('custom_dates: false volta às datas dos dias atuais do cartão', async () => {
    const { ana, base, dec, card, statement, patch } = await setup();
    await patch({ closing_date: '2026-12-29', due_date: '2027-01-06' });
    await call(ana, 'PATCH', `${base}/accounts/${card.id}`, { due_day: 8 });

    const res = await patch({ custom_dates: false });

    const want = { closing_date: '2026-12-28', due_date: '2027-01-08', custom_dates: false };
    expect(res.json<Statement>()).toMatchObject(want);
    await call(ana, 'PATCH', `${base}/accounts/${card.id}`, { due_day: 9 });
    expect(await statement(dec.id)).toMatchObject({ due_date: '2027-01-09' });
  });

  it('a sugestão de ciclo usa o fechamento ajustado', async () => {
    const { ana, base, dec, jan, card, patch } = await setup();
    const suggest = async () =>
      (
        await call(ana, 'GET', `${base}/cycles/suggest?date=2026-12-29&account_id=${card.id}`)
      ).json<{ cycle: { id: string } }>().cycle.id;
    expect(await suggest()).toBe(jan.id);

    await patch({ closing_date: '2026-12-29' });

    expect(await suggest()).toBe(dec.id);
  });

  it('ciclo fechado: 409 CYCLE_CLOSED', async () => {
    const { dec, statement, patch } = await setup();
    const { id } = await statement(dec.id);
    await asOwnerUnguarded(`UPDATE cycles SET status = 'closed', closed_at = now() WHERE id = $1`, [
      dec.id,
    ]);

    const res = await patch({ due_date: '2027-01-06' }, id);

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
  });

  it('inexistente ou de outro workspace: 404; viewer: 403', async () => {
    const { ws, base, dec, statement, patch } = await setup();
    const other = await setup();
    const foreign = await other.statement(other.dec.id);
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await patch({ due_date: '2027-01-06' }, randomUUID())).statusCode).toBe(404);
    expect((await patch({ due_date: '2027-01-06' }, foreign.id)).statusCode).toBe(404);
    const { id } = await statement(dec.id);
    const res = await call(viewer, 'PATCH', `${base}/statements/${id}`, { due_date: '2027-01-06' });
    expect(res.statusCode).toBe(403);
  });
});
