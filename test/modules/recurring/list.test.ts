import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRecurringTemplate,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Template {
  id: string;
  type: string;
  description: string;
  amount_cents: number;
  day_of_month: number | null;
  starts_on_month: string;
  ends_on_month: string | null;
  archived_at: string | null;
  is_active_now: boolean;
  [k: string]: unknown;
}

interface Body {
  items: Template[];
  totals: { income_cents: number; expense_cents: number };
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('GET {ws}/recurring-templates (BE-090)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclo dez-26 aberto. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' });
    return { ana, ws };
  };

  const get = async (user: { id: string }, wsId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${wsId}/recurring-templates${query}`,
      headers: await login(user),
    });

  it('receitas primeiro, depois por dia (sem dia no fim) e descrição; objeto completo', async () => {
    const s = await setup();
    const itau = await makeAccount(s.ws, { name: 'Itaú' });
    const condominio = await makeRecurringTemplate(s.ws, {
      description: 'Condomínio',
      day_of_month: 10,
      account_id: itau.id,
      starts_on_month: '2026-01-01',
    });
    const netflix = await makeRecurringTemplate(s.ws, {
      description: 'Netflix',
      amount_cents: 5590,
      starts_on_month: '2026-01-01',
    });
    const luz = await makeRecurringTemplate(s.ws, {
      description: 'Luz',
      amount_cents: 20000,
      day_of_month: 3,
      starts_on_month: '2026-01-01',
    });
    const salario = await makeRecurringTemplate(s.ws, {
      type: 'income',
      description: 'Salário',
      amount_cents: 900000,
      day_of_month: 5,
      starts_on_month: '2026-01-01',
    });
    const mesada = await makeRecurringTemplate(s.ws, {
      type: 'income',
      description: 'Mesada',
      amount_cents: 50000,
      day_of_month: 20,
      starts_on_month: '2026-01-01',
    });

    const res = await get(s.ana, s.ws.id);

    expect(res.statusCode).toBe(200);
    const body = res.json<Body>();
    expect(body.items.map((t) => t.id)).toEqual([
      salario.id,
      mesada.id,
      luz.id,
      condominio.id,
      netflix.id,
    ]);
    expect(body.items[3]).toEqual({
      id: condominio.id,
      type: 'expense',
      description: 'Condomínio',
      amount_cents: 65000,
      account_id: itau.id,
      category_id: null,
      counterparty_person_id: null,
      split_rule_id: null,
      shares: [],
      day_of_month: 10,
      starts_on_month: '2026-01-01',
      ends_on_month: null,
      archived_at: null,
      is_active_now: true,
    });
    expect(body.totals).toEqual({ income_cents: 950000, expense_cents: 65000 + 5590 + 20000 });
  });

  it('arquivados fora por padrão; include_archived=true traz, sem contar nos totais', async () => {
    const s = await setup();
    const active = await makeRecurringTemplate(s.ws, { starts_on_month: '2026-01-01' });
    const archived = await makeRecurringTemplate(s.ws, {
      description: 'Academia',
      starts_on_month: '2026-01-01',
      archived: true,
    });

    const def = (await get(s.ana, s.ws.id)).json<Body>();
    const all = (await get(s.ana, s.ws.id, '?include_archived=true')).json<Body>();

    expect(def.items.map((t) => t.id)).toEqual([active.id]);
    expect(all.items.map((t) => t.id).sort()).toEqual([active.id, archived.id].sort());
    const arch = all.items.find((t) => t.id === archived.id)!;
    expect(arch.archived_at).toEqual(expect.any(String));
    expect(arch.is_active_now).toBe(false);
    expect(all.totals).toEqual({ income_cents: 0, expense_cents: 65000 });
  });

  it('ends_on_month passado → is_active_now false e fora dos totais', async () => {
    const s = await setup();
    await makeRecurringTemplate(s.ws, {
      description: 'Seguro',
      starts_on_month: '2026-01-01',
      ends_on_month: '2026-11-01',
    });

    const body = (await get(s.ana, s.ws.id)).json<Body>();

    expect(body.items[0]!.is_active_now).toBe(false);
    expect(body.totals.expense_cents).toBe(0);
  });

  it('starts_on_month futuro → is_active_now false; mês do ciclo nas pontas → true', async () => {
    const s = await setup();
    const future = await makeRecurringTemplate(s.ws, {
      description: 'Futuro',
      starts_on_month: '2027-01-01',
    });
    const edge = await makeRecurringTemplate(s.ws, {
      description: 'Só dez',
      starts_on_month: '2026-12-01',
      ends_on_month: '2026-12-01',
    });

    const items = (await get(s.ana, s.ws.id)).json<Body>().items;

    expect(items.find((t) => t.id === future.id)!.is_active_now).toBe(false);
    expect(items.find((t) => t.id === edge.id)!.is_active_now).toBe(true);
  });

  it('type filtra os itens; totals continua com os dois tipos', async () => {
    const s = await setup();
    const salario = await makeRecurringTemplate(s.ws, {
      type: 'income',
      description: 'Salário',
      amount_cents: 900000,
      starts_on_month: '2026-01-01',
    });
    await makeRecurringTemplate(s.ws, { starts_on_month: '2026-01-01' });

    const body = (await get(s.ana, s.ws.id, '?type=income')).json<Body>();

    expect(body.items.map((t) => t.id)).toEqual([salario.id]);
    expect(body.totals).toEqual({ income_cents: 900000, expense_cents: 65000 });
  });

  it('sem modelos: lista vazia e totais zerados; não mostra de outro workspace', async () => {
    const s = await setup();
    const other = await makeRegisteredUser();
    await makeRecurringTemplate({ id: other.workspaceId }, { starts_on_month: '2026-01-01' });

    expect((await get(s.ana, s.ws.id)).json<Body>()).toEqual({
      items: [],
      totals: { income_cents: 0, expense_cents: 0 },
    });
  });

  it.each([
    ['type inválido', '?type=transfer', 'type'],
    ['include_archived inválido', '?include_archived=sim', 'include_archived'],
  ])('%s → 400', async (_name, query, field) => {
    const s = await setup();

    const res = await get(s.ana, s.ws.id, query);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toContain(field);
  });

  it('viewer lê; sem acesso ao workspace → 404', async () => {
    const s = await setup();
    const viewer = await makeUser();
    const stranger = await makeUser();
    await addMember(s.ws, viewer, 'viewer');

    expect((await get(viewer, s.ws.id)).statusCode).toBe(200);
    const denied = await get(stranger, s.ws.id);
    expect(denied.statusCode).toBe(404);
    expect(denied.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
