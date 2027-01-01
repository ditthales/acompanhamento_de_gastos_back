import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../src/app.js';
import { DueReminders, localTime } from '../../../src/modules/push/reminders.js';
import type { NotificationPreferencesBody } from '../../../src/modules/push/schemas.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makePerson,
  makeTransaction,
  makeUser,
  makeWorkspace,
  type TestCycle,
} from '../../helpers/factories.js';
import { makeDevice, TEST_VAPID } from '../../helpers/push.js';

interface Payload {
  title: string;
  body?: string;
  path: string;
  badge: number;
}

/** 9h de São Paulo. */
const NINE = '2026-12-15T12:00:00Z';

describe('vencimentos (BE-202)', () => {
  let app: App;
  let user: { id: string };
  let ws: { id: string };
  let cycle: TestCycle;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp(TEST_VAPID);
    user = await makeUser();
    ws = await makeWorkspace(user);
    cycle = await makeCycle(ws, { start_date: '2026-12-01', end_date: '2026-12-31' });
  });
  afterEach(() => app.close());

  const addDevice = (who = user) => {
    const { endpoint, keys } = makeDevice();
    return asOwner(
      'INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)',
      [who.id, endpoint, keys.p256dh, keys.auth],
    );
  };
  const prefer = async (fields: Partial<NotificationPreferencesBody>) => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/me/notification-preferences',
      headers: await login(user),
      payload: fields,
    });
    expect(res.statusCode).toBe(200);
  };
  const bill = (description: string, due_date: string, rest: object = {}, where = { ws, cycle }) =>
    addBill(where, { description, due_date, ...rest });
  const addBill = async (
    where: { ws: { id: string }; cycle: TestCycle },
    b: {
      description: string;
      due_date: string;
      type?: 'expense' | 'income';
      amount_cents?: number;
      settled?: boolean;
      person?: { id: string };
    },
  ) => {
    const { id } = await makeTransaction(where.ws, {
      cycle: where.cycle,
      description: b.description,
      type: b.type ?? 'expense',
      amount_cents: b.amount_cents ?? 10_000,
    });
    await asOwner(
      `UPDATE transactions SET due_date = $2, settled_at = CASE WHEN $3 THEN now() END WHERE id = $1`,
      [id, b.due_date, b.settled ?? false],
    );
    return id;
  };
  const wake = vi.fn();
  const reminders = (at: string) => new DueReminders({ wake }, app.log, () => new Date(at));
  const run = (at = NINE) => reminders(at).flush();
  const queued = async (who = user) =>
    (
      await asOwner<{ payload: Payload; topic: string; expires_at: Date }>(
        `SELECT o.payload, o.topic, o.expires_at FROM push_outbox o
           JOIN push_subscriptions s ON s.id = o.subscription_id
          WHERE s.user_id = $1 ORDER BY o.created_at, o.payload->>'path'`,
        [who.id],
      )
    ).rows;
  const get = async (query = '', who = user, space = ws) =>
    app.inject({
      url: `/v1/workspaces/${space.id}/due-items${query}`,
      headers: await login(who),
    });

  describe('lembrete', () => {
    beforeEach(() => addDevice());

    it('avisa uma vez por dia, com o texto, o caminho, o número e o prazo certos', async () => {
      wake.mockClear();
      await bill('Aluguel', '2026-12-15', { amount_cents: 120_000 });
      await bill('Luz', '2026-12-10');
      await prefer({ show_details: true });

      await run();
      await run('2026-12-15T12:05:00Z');

      const pushes = await queued();
      expect(pushes).toHaveLength(1);
      expect(pushes[0]!.payload).toEqual({
        title: 'Aluguel vence hoje',
        body: 'R$ 1.200,00',
        path: `/ciclos/${cycle.id}?espaco=${ws.id}`,
        badge: 2,
      });
      expect(pushes[0]!.topic).toMatch(/^v-[\w-]{16}$/);
      expect(new Date(pushes[0]!.expires_at).toISOString()).toBe('2026-12-16T02:59:00.000Z');
      expect(wake).toHaveBeenCalledOnce();
    });

    it('com duas instâncias ao mesmo tempo, manda um só', async () => {
      await bill('Aluguel', '2026-12-15');
      await Promise.all([run(), run(), run()]);
      expect(await queued()).toHaveLength(1);
    });

    it('espera a hora escolhida, avisa mais tarde se a API estava fora, e não manda depois das 22h', async () => {
      await bill('Aluguel', '2026-12-15');
      await run('2026-12-15T11:59:00Z');
      expect(await queued()).toHaveLength(0);
      await run('2026-12-16T01:00:00Z'); // 22h
      expect(await queued()).toHaveLength(0);
      await run('2026-12-15T14:00:00Z'); // 11h
      expect(await queued()).toHaveLength(1);
    });

    it('usa o fuso de cada pessoa', async () => {
      const kenji = await makeUser();
      await asOwner(`UPDATE users SET timezone = 'Asia/Tokyo' WHERE id = $1`, [kenji.id]);
      await addMember(ws, kenji, 'viewer');
      await addDevice(kenji);
      await bill('Aluguel', '2026-12-16');

      // Em Tóquio já são 9h do dia 16; em São Paulo, 21h do dia 15.
      await run('2026-12-16T00:00:00Z');
      expect((await queued(kenji)).map((p) => p.payload.title)).toEqual(['1 conta vence hoje']);
      expect((await queued()).map((p) => p.payload.title)).toEqual(['1 conta vence amanhã']);
    });

    it('no dia seguinte avisa de novo, mas do atraso antigo, não', async () => {
      await bill('Aluguel', '2026-12-15');
      await run();
      await run('2026-12-16T12:00:00Z');
      await run('2026-12-17T12:00:00Z');
      const { rows } = await asOwner<{ n: number }>(
        'SELECT count(*)::int AS n FROM due_reminders_sent',
      );
      expect(rows[0]!.n).toBe(3);
      // A de hoje tomou o lugar da de ontem, que ainda não tinha saído.
      expect((await queued()).map((p) => p.payload)).toEqual([
        expect.objectContaining({ title: '1 conta venceu ontem', badge: 1 }),
      ]);
    });

    it('não fala do que já foi pago, nem do que é de ciclo fechado', async () => {
      await bill('Paga', '2026-12-15', { settled: true });
      const old = await makeCycle(ws, { start_date: '2026-11-01', end_date: '2026-11-30' });
      await bill('Esquecida', '2026-12-15', {}, { ws, cycle: old });
      await asOwner(`UPDATE cycles SET status = 'closed' WHERE id = $1`, [old.id]);
      await run();
      expect(await queued()).toHaveLength(0);
    });

    it('sem receitas, elas saem do aviso e do número', async () => {
      await prefer({ include_income: false });
      await bill('Salário', '2026-12-15', { type: 'income' });
      await run();
      expect(await queued()).toHaveLength(0);
    });

    it('um aviso por espaço, com o número somando todos; arquivado fica de fora', async () => {
      const other = await makeWorkspace(user, 'Casa');
      const archived = await makeWorkspace(user, 'Antigo');
      for (const space of [other, archived]) {
        const c = await makeCycle(space, { start_date: '2026-12-01', end_date: '2026-12-31' });
        await bill('Conta', '2026-12-15', {}, { ws: space, cycle: c });
      }
      await asOwner('UPDATE workspaces SET archived_at = now() WHERE id = $1', [archived.id]);
      await bill('Aluguel', '2026-12-15');

      await run();
      const pushes = await queued();
      expect(pushes.map((p) => p.payload.badge)).toEqual([2, 2]);
      expect(new Set(pushes.map((p) => p.topic)).size).toBe(2);
      expect(pushes.map((p) => p.payload.path.split('=')[1]).sort()).toEqual(
        [ws.id, other.id].sort(),
      );
    });

    it('não procura quem desligou o lembrete, excluiu a conta ou não tem aparelho', async () => {
      const [gone, noDevice] = [await makeUser(), await makeUser()];
      for (const who of [gone, noDevice]) await addMember(ws, who, 'viewer');
      await addDevice(gone);
      await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [gone.id]);
      await prefer({ due_reminders: false });
      await bill('Aluguel', '2026-12-15');
      await run();
      const { rows } = await asOwner('SELECT 1 FROM due_reminders_sent');
      expect(rows).toHaveLength(0);
    });

    it('a falha de uma pessoa não segura as outras, e ela é tentada de novo', async () => {
      const bad = await makeUser();
      await addMember(ws, bad, 'viewer');
      await addDevice(bad);
      await asOwner(`UPDATE users SET timezone = 'Lugar/Nenhum' WHERE id = $1`, [bad.id]);
      await bill('Aluguel', '2026-12-15');
      await run();
      expect(await queued()).toHaveLength(1);
      await asOwner(`UPDATE users SET timezone = 'America/Sao_Paulo' WHERE id = $1`, [bad.id]);
      await run();
      expect(await queued(bad)).toHaveLength(1);
    });
  });

  describe('GET {ws}/due-items', () => {
    const today = localTime(new Date(), 'America/Sao_Paulo').date;
    const day = (n: number) =>
      new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

    it('lista por vencimento, e os contadores não dependem de `until`', async () => {
      await bill('Futura', day(2));
      await bill('Hoje', today);
      await bill('Atrasada', day(-9));
      await bill('Paga', today, { settled: true });

      const res = await get();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ today, until: today, overdue_count: 1, today_count: 1 });
      expect(res.json<{ items: unknown[] }>().items).toEqual([
        expect.objectContaining({ label: 'Atrasada', cycle_id: cycle.id, pending_cents: 10_000 }),
        expect.objectContaining({ label: 'Hoje', type: 'expense', item_kind: 'transaction' }),
      ]);

      const labels = async (until: string) => {
        const body = (await get(`?until=${until}`)).json<{
          items: { label: string }[];
          overdue_count: number;
          today_count: number;
        }>();
        expect(body).toMatchObject({ until, overdue_count: 1, today_count: 1 });
        return body.items.map((i) => i.label);
      };
      expect(await labels(day(2))).toEqual(['Atrasada', 'Hoje', 'Futura']);
      expect(await labels(day(-1))).toEqual(['Atrasada']);
    });

    it('a soma é o número que vai na notificação', async () => {
      await addDevice();
      await bill('Hoje', today);
      await bill('Atrasada', day(-9));
      await bill('Receber', today, { type: 'income' });
      // 12h em UTC são 9h em São Paulo, na mesma data.
      await run(`${today}T12:00:00Z`);
      const { overdue_count, today_count } = (await get()).json<Record<string, number>>();
      expect((await queued())[0]!.payload.badge).toBe(overdue_count! + today_count!);
      expect(overdue_count! + today_count!).toBe(3);

      await prefer({ include_income: false });
      expect((await get()).json()).toMatchObject({ overdue_count: 1, today_count: 1 });
    });

    it('fatura paga em parte mostra o que falta; pessoa com combinado, o combinado', async () => {
      const card = await makeAccount(ws, { name: 'Azul', kind: 'credit_card' });
      await makeTransaction(ws, { cycle, account_id: card.id, amount_cents: 50_000 });
      await asOwner(
        `INSERT INTO account_statements (workspace_id, cycle_id, account_id, due_date)
         VALUES ($1, $2, $3, $4) ON CONFLICT (cycle_id, account_id) DO UPDATE SET due_date = $4`,
        [ws.id, cycle.id, card.id, today],
      );
      const headers = await login(user);
      const { rows } = await asOwner<{ id: string }>(
        'SELECT id FROM account_statements WHERE account_id = $1',
        [card.id],
      );
      const paid = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${ws.id}/statements/${rows[0]!.id}/settle`,
        headers,
        payload: { settled_amount_cents: 30_000 },
      });
      expect(paid.statusCode).toBe(200);

      const bia = await makePerson(ws, { name: 'Bia' });
      const debt = await bill('Empréstimo', today, { type: 'income', amount_cents: 90_000 });
      await asOwner('UPDATE transactions SET counterparty_person_id = $2 WHERE id = $1', [
        debt,
        bia.id,
      ]);
      const agreed = await app.inject({
        method: 'PUT',
        url: `/v1/workspaces/${ws.id}/cycles/${cycle.id}/people/${bia.id}/agreement`,
        headers,
        payload: { amount_cents: 40_000 },
      });
      expect(agreed.statusCode).toBeLessThan(300);

      expect((await get()).json<{ items: unknown[] }>().items).toEqual([
        expect.objectContaining({ item_kind: 'statement', label: 'Azul', pending_cents: 20_000 }),
        expect.objectContaining({ item_kind: 'receivable', label: 'Bia', pending_cents: 40_000 }),
      ]);
    });

    it('só para membros, e com data válida', async () => {
      expect((await get('', await makeUser())).statusCode).toBe(404);
      expect((await get('?until=amanha')).statusCode).toBe(400);
    });
  });
});
