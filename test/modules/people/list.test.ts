import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb, asOwnerUnguarded } from '../../helpers/db.js';
import { addMember, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface PersonItem {
  id: string;
  name: string;
  is_self: boolean;
  notes: string | null;
  archived_at: string | null;
  balance_cents: number;
}

describe('GET {ws}/people (BE-023)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const list = async (user: { id: string }, workspaceId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/people${query}`,
      headers: await login(user),
    });

  const names = (items: PersonItem[]) => items.map((p) => p.name);

  const addPeople = async (workspaceId: string, ...people: [string, boolean?][]) => {
    const { rows } = await asOwner<{ id: string; name: string }>(
      `INSERT INTO people (workspace_id, name, archived_at)
       SELECT $1, n, CASE WHEN a THEN now() END
         FROM unnest($2::text[], $3::boolean[]) AS t(n, a)
       RETURNING id, name`,
      [workspaceId, people.map(([n]) => n), people.map(([, a]) => a ?? false)],
    );
    return Object.fromEntries(rows.map((r) => [r.name, r.id]));
  };

  const addCycle = async (workspaceId: string, month: string) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status)
       VALUES ($1, $2::text, $2::date, $2::date, ($2::date + interval '1 month - 1 day')::date, 'closed')
       RETURNING id`,
      [workspaceId, month],
    );
    return rows[0]!.id;
  };

  /** Lançamento com uma parte de `cents` atribuída à pessoa: ela passa a me dever `cents`. */
  const addShare = async (
    workspaceId: string,
    cycleId: string,
    personId: string,
    cents: number,
  ) => {
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents, occurred_on)
       VALUES ($1, $2, 'expense', 'Mercado', $3, '2026-11-10') RETURNING id`,
      [workspaceId, cycleId, cents],
    );
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [workspaceId, rows[0]!.id, personId, cents],
    );
    return rows[0]!.id;
  };

  /** Acerto: a pessoa me passou `cents` (reduz o saldo dela). */
  const addSettlement = async (
    workspaceId: string,
    cycleId: string,
    personId: string,
    cents: number,
  ) =>
    asOwnerUnguarded(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, $4, '2026-11-20')`,
      [workspaceId, personId, cycleId, cents],
    );

  it('workspace novo: só "eu", com saldo 0', async () => {
    const ana = await makeRegisteredUser();

    const res = await list(ana, ana.workspaceId);

    expect(res.statusCode).toBe(200);
    const { items } = res.json<{ items: PersonItem[] }>();
    expect(items).toEqual([
      {
        id: expect.any(String) as string,
        name: 'Usuário de teste',
        is_self: true,
        notes: null,
        archived_at: null,
        balance_cents: 0,
      },
    ]);
  });

  it('"eu" vem primeiro e as demais em ordem alfabética, sem diferenciar maiúsculas', async () => {
    const ana = await makeRegisteredUser();
    await addPeople(ana.workspaceId, ['Parceira'], ['Mãe'], ['bia'], ['Zé']);

    const { items } = (await list(ana, ana.workspaceId)).json<{ items: PersonItem[] }>();

    expect(names(items)).toEqual(['Usuário de teste', 'bia', 'Mãe', 'Parceira', 'Zé']);
    expect(items.map((p) => p.is_self)).toEqual([true, false, false, false, false]);
  });

  it('"eu" vem primeiro mesmo com nome que viria depois na ordem alfabética', async () => {
    const ana = await makeRegisteredUser();
    await asOwner(`UPDATE people SET name = 'Zuleica' WHERE workspace_id = $1 AND is_self`, [
      ana.workspaceId,
    ]);
    await addPeople(ana.workspaceId, ['Parceira'], ['Mãe']);

    const { items } = (await list(ana, ana.workspaceId)).json<{ items: PersonItem[] }>();

    expect(names(items)).toEqual(['Zuleica', 'Mãe', 'Parceira']);
  });

  it('arquivada some da lista padrão e aparece com include_archived=true', async () => {
    const ana = await makeRegisteredUser();
    await addPeople(ana.workspaceId, ['Mãe'], ['Ex-colega', true]);

    const padrao = (await list(ana, ana.workspaceId)).json<{ items: PersonItem[] }>();
    const falso = (await list(ana, ana.workspaceId, '?include_archived=false')).json<{
      items: PersonItem[];
    }>();
    const todas = (await list(ana, ana.workspaceId, '?include_archived=true')).json<{
      items: PersonItem[];
    }>();

    expect(names(padrao.items)).toEqual(['Usuário de teste', 'Mãe']);
    expect(names(falso.items)).toEqual(['Usuário de teste', 'Mãe']);
    expect(names(todas.items)).toEqual(['Usuário de teste', 'Ex-colega', 'Mãe']);
    const arquivada = todas.items.find((p) => p.name === 'Ex-colega')!;
    const { rows } = await asOwner<{ archived_at: Date }>(
      'SELECT archived_at FROM people WHERE id = $1',
      [arquivada.id],
    );
    expect(arquivada.archived_at).toBe(rows[0]!.archived_at.toISOString());
  });

  it('include_archived=talvez: 400 VALIDATION_ERROR', async () => {
    const ana = await makeRegisteredUser();

    const res = await list(ana, ana.workspaceId, '?include_archived=talvez');

    expect(res.statusCode).toBe(400);
    const { error } = res.json<{ error: { code: string; details: { field: string }[] } }>();
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details.map((d) => d.field)).toContain('include_archived');
  });

  it('parâmetro de query desconhecido: 400 VALIDATION_ERROR', async () => {
    const ana = await makeRegisteredUser();

    const res = await list(ana, ana.workspaceId, '?foo=1');

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
  });

  it('balance_cents soma os saldos da pessoa em todos os ciclos (+100 e −30 → 70)', async () => {
    const ana = await makeRegisteredUser();
    const ws = ana.workspaceId;
    const { Mãe: mae, Parceira: parceira } = await addPeople(ws, ['Mãe'], ['Parceira']);
    const out = await addCycle(ws, '2026-10-01');
    const nov = await addCycle(ws, '2026-11-01');
    // Mãe: +100 em outubro; em novembro deve 20 e me passou 50 → −30.
    await addShare(ws, out, mae!, 100);
    await addShare(ws, nov, mae!, 20);
    await addSettlement(ws, nov, mae!, 50);
    // Parceira: só um lançamento excluído, que não conta.
    const excluido = await addShare(ws, nov, parceira!, 999);
    await asOwnerUnguarded('UPDATE transactions SET deleted_at = now() WHERE id = $1', [excluido]);

    const { items } = (await list(ana, ws)).json<{ items: PersonItem[] }>();

    const { rows } = await asOwner<{ total: string }>(
      'SELECT SUM(balance_cents)::text AS total FROM person_cycle_balances WHERE person_id = $1',
      [mae],
    );
    expect(Number(rows[0]!.total)).toBe(70);
    expect(items.find((p) => p.name === 'Mãe')!.balance_cents).toBe(70);
    expect(items.find((p) => p.name === 'Parceira')!.balance_cents).toBe(0);
    expect(items.find((p) => p.is_self)!.balance_cents).toBe(0);
  });

  it('saldo negativo: eu devo à pessoa', async () => {
    const ana = await makeRegisteredUser();
    const ws = ana.workspaceId;
    const { Mãe: mae } = await addPeople(ws, ['Mãe']);
    const nov = await addCycle(ws, '2026-11-01');
    await addSettlement(ws, nov, mae!, 4500);

    const { items } = (await list(ana, ws)).json<{ items: PersonItem[] }>();

    expect(items.find((p) => p.name === 'Mãe')!.balance_cents).toBe(-4500);
  });

  it('não lista pessoas de outro workspace', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await addPeople(bia.workspaceId, ['Carla']);

    const { items } = (await list(ana, ana.workspaceId)).json<{ items: PersonItem[] }>();

    expect(names(items)).toEqual(['Usuário de teste']);
  });

  it('viewer consegue listar', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'viewer');
    await addPeople(ana.workspaceId, ['Mãe']);

    const res = await list(bia, ana.workspaceId);

    expect(res.statusCode).toBe(200);
    expect(names(res.json<{ items: PersonItem[] }>().items)).toEqual(['Usuário de teste', 'Mãe']);
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();

    const res = await list(bia, ana.workspaceId);

    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('sem token: 401 UNAUTHENTICATED', async () => {
    const ana = await makeRegisteredUser();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/people`,
    });

    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });
});
