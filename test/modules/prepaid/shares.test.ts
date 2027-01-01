import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makePerson, makeRegisteredUser } from '../../helpers/factories.js';
import { client, errorOf, type Card, type Client } from '../../helpers/prepaid.js';

interface Share {
  person_id: string;
  name: string;
  shared: boolean;
  show_movements: boolean;
}
interface Shared {
  items: (Card & { show_movements: boolean })[];
}
interface Movements {
  items: Record<string, unknown>[];
  next_cursor: string | null;
}
type User = { id: string; workspaceId: string };

describe('compartilhar um cartão pré-pago (BE-205)', () => {
  let app: App;
  let ana: User;
  let bia: User;
  let ws: { id: string };
  let api: Client;
  let person: { id: string };
  let meal: Card;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    ana = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
    ws = { id: ana.workspaceId };
    api = client(app, ws, ana);
    person = await makePerson(ws, { name: 'Bia' });
    await link(person, bia);
    meal = await api.ok<Card>('POST', '/prepaid-cards', {
      name: 'Refeição',
      balance_cents: 50000,
      topup_cents: 80000,
      topup_day: 1,
    });
    await api.ok('POST', '/prepaid-cards', { name: 'Alimentação', balance_cents: 30000 });
    await api.ok('POST', `/prepaid-cards/${meal.id}/movements`, {
      kind: 'spend',
      amount_cents: 8000,
      description: 'Padaria',
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const link = (who: { id: string }, user: { id: string } | null) =>
    asOwner('UPDATE people SET linked_user_id = $2 WHERE id = $1', [who.id, user?.id ?? null]);
  const share = (who: { id: string }, payload: object = {}, card = meal) =>
    api.call('PUT', `/prepaid-cards/${card.id}/shares/${who.id}`, payload);
  const shares = async () =>
    (await api.ok<{ items: Share[] }>('GET', `/prepaid-cards/${meal.id}/shares`)).items;
  /** O que a pessoa ligada recebe em `/v1/debts/…`. */
  const see = async (path = '/prepaid-cards', user = bia, who = person) =>
    app.inject({ url: `/v1/debts/${who.id}${path}`, headers: await login(user) });
  const cards = async (user = bia, who = person) =>
    (await see('/prepaid-cards', user, who)).json<Shared>().items;
  const movementsPath = () => `/prepaid-cards/${meal.id}/movements`;

  it('nenhum cartão nasce compartilhado, e o exemplo da D-049 passo a passo', async () => {
    const debts = async () =>
      (await app.inject({ url: '/v1/debts', headers: await login(bia) })).json<object>();
    const before = await debts();
    expect(await cards()).toEqual([]);
    expect(await shares()).toEqual([
      { person_id: person.id, name: 'Bia', shared: false, show_movements: false },
    ]);

    const res = await share(person);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      person_id: person.id,
      name: 'Bia',
      shared: true,
      show_movements: false,
    });
    const own = await api.ok<Card>('GET', `/prepaid-cards/${meal.id}`);
    expect(await cards()).toEqual([
      {
        id: meal.id,
        name: 'Refeição',
        color: null,
        balance_cents: 42000,
        next_topup_on: own.next_topup_on,
        overdue_topup_on: null,
        per_day_cents: own.per_day_cents,
        show_movements: false,
      },
    ]);
    expect((await see(movementsPath())).statusCode).toBe(404);

    await share(person, { show_movements: true });
    const page = (await see(movementsPath())).json<Movements>();
    expect(page.items.map((m) => [m.kind, m.description, m.amount_cents])).toEqual([
      ['spend', 'Padaria', -8000],
      ['opening', null, 50000],
    ]);
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual([
        'amount_cents',
        'description',
        'id',
        'kind',
        'occurred_on',
      ]);
    }
    expect(await debts()).toEqual(before);

    const removed = await app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${ws.id}/members/${bia.id}`,
      headers: await login(ana),
    });
    expect(removed.statusCode, removed.body).toBe(204);
    expect((await see()).statusCode).toBe(404);
    await link(person, bia);
    expect(await cards()).toEqual([]);
    expect((await see(movementsPath())).statusCode).toBe(404);
  });

  it('pagina os movimentos', async () => {
    await share(person, { show_movements: true });
    const first = (await see(`${movementsPath()}?limit=1`)).json<Movements>();
    expect(first.items).toMatchObject([{ kind: 'spend' }]);
    const second = (
      await see(`${movementsPath()}?limit=1&cursor=${first.next_cursor!}`)
    ).json<Movements>();
    expect(second).toMatchObject({ items: [{ kind: 'opening' }], next_cursor: null });
  });

  it('outra pessoa ligada não vê, nem pelo cadastro da Bia', async () => {
    const leo = await makeRegisteredUser({ email: 'leo@exemplo.com' });
    const other = await makePerson(ws, { name: 'Leo' });
    await link(other, leo);
    await share(person, { show_movements: true });

    expect(await cards(leo, other)).toEqual([]);
    expect((await see(movementsPath(), leo, other)).statusCode).toBe(404);
    expect((await see('/prepaid-cards', leo)).statusCode).toBe(404);
    expect((await see(movementsPath(), leo)).statusCode).toBe(404);
    expect((await shares()).map((s) => [s.name, s.shared])).toEqual([
      ['Bia', true],
      ['Leo', false],
    ]);
  });

  it('o acesso acaba ao parar de compartilhar e ao arquivar, e volta ao restaurar', async () => {
    const stop = () => api.call('DELETE', `/prepaid-cards/${meal.id}/shares/${person.id}`);
    await share(person, { show_movements: true });

    await api.ok('DELETE', `/prepaid-cards/${meal.id}`);
    expect(await cards()).toEqual([]);
    expect((await see(movementsPath())).statusCode).toBe(404);
    expect(errorOf(await share(person))).toEqual([422, 'BUSINESS_RULE', 'archived_reference']);
    await api.ok('PATCH', `/prepaid-cards/${meal.id}`, { archived: false });
    expect(await cards()).toMatchObject([{ id: meal.id, show_movements: true }]);

    await asOwner('UPDATE workspaces SET archived_at = now() WHERE id = $1', [ws.id]);
    expect((await see()).statusCode).toBe(404);
    expect((await see(movementsPath())).statusCode).toBe(404);
    await asOwner('UPDATE workspaces SET archived_at = NULL WHERE id = $1', [ws.id]);

    for (let i = 0; i < 2; i += 1) expect((await stop()).statusCode).toBe(204);
    expect(await cards()).toEqual([]);
    expect((await see(movementsPath())).statusCode).toBe(404);
  });

  it('recusa quem não está ligado, a pessoa "eu" e ids de outro espaço', async () => {
    const leo = await makePerson(ws, { name: 'Leo' });
    const notLinked = [422, 'BUSINESS_RULE', 'person_not_linked'];
    expect(errorOf(await share(leo))).toEqual(notLinked);
    const { rows } = await asOwner<{ id: string }>(
      'SELECT id FROM people WHERE workspace_id = $1 AND is_self',
      [ws.id],
    );
    await link(rows[0]!, ana);
    expect(errorOf(await share(rows[0]!))).toEqual(notLinked);
    expect((await shares()).map((s) => s.name)).toEqual(['Bia']);

    const foreign = await makePerson({ id: bia.workspaceId }, { name: 'Ana' });
    await link(foreign, ana);
    expect((await share(foreign)).statusCode).toBe(404);
    const theirs = client(app, { id: bia.workspaceId }, bia);
    for (const method of ['PUT', 'DELETE'] as const) {
      const path = `/prepaid-cards/${meal.id}/shares/${foreign.id}`;
      expect((await theirs.call(method, path, method === 'PUT' ? {} : undefined)).statusCode).toBe(
        404,
      );
    }
    expect((await theirs.call('GET', `/prepaid-cards/${meal.id}/shares`)).statusCode).toBe(404);
  });

  it('só o dono compartilha; a pessoa ligada não entra em {ws}', async () => {
    const path = `/prepaid-cards/${meal.id}/shares`;
    for (const role of ['editor', 'viewer'] as const) {
      const member = await makeRegisteredUser({ email: `${role}@exemplo.com` });
      await addMember(ws, member, role);
      const c = client(app, ws, member);
      expect((await c.call('GET', path)).statusCode).toBe(403);
      expect((await c.call('PUT', `${path}/${person.id}`, {})).statusCode).toBe(403);
      expect((await c.call('DELETE', `${path}/${person.id}`)).statusCode).toBe(403);
    }
    await share(person, { show_movements: true });
    const guest = client(app, ws, bia);
    for (const p of ['/prepaid-cards', `/prepaid-cards/${meal.id}`, movementsPath(), path]) {
      expect(errorOf(await guest.call('GET', p)).slice(0, 2), p).toEqual([
        404,
        'WORKSPACE_NOT_FOUND',
      ]);
    }
  });

  it('o histórico diz o cartão e a pessoa', async () => {
    await share(person);
    const { rows } = await asOwner<{ item: object; action: string; after: object }>(
      `SELECT item, action, after FROM audit_log WHERE table_name = 'prepaid_card_shares'`,
    );
    expect(rows).toMatchObject([
      {
        action: 'INSERT',
        item: { name: 'Refeição', person_id: person.id, card_id: meal.id },
        after: { show_movements: false },
      },
    ]);
  });
});
