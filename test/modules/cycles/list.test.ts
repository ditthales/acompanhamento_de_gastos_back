import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { resetDb } from '../../helpers/db.js';
import { addMember, makeCycle, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface CycleItem {
  id: string;
  label: string;
  reference_month: string;
  start_date: string;
  end_date: string;
  status: string;
  notes: string | null;
  created_at: string;
  closed_at: string | null;
}

describe('GET {ws}/cycles (BE-050)', () => {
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
      url: `/v1/workspaces/${workspaceId}/cycles${query}`,
      headers: await login(user),
    });

  const months = (items: CycleItem[]) => items.map((c) => c.reference_month);

  /** Ciclos de 5 a 4 do mês seguinte, um por mês de `2026-MM` dado, com o estado. */
  const addCycles = async (
    ws: { id: string },
    ...cycles: [string, ('planned' | 'open' | 'closed')?][]
  ) => {
    for (const [ym, status] of cycles) {
      const [y, m] = ym.split('-').map(Number) as [number, number];
      const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
      await makeCycle(ws, {
        start_date: `${ym}-05`,
        end_date: `${next}-04`,
        status: status ?? 'planned',
        label: ym,
      });
    }
  };

  it('workspace sem ciclos: lista vazia', async () => {
    const ana = await makeRegisteredUser();

    const res = await list(ana, ana.workspaceId);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [] });
  });

  it('devolve o objeto Ciclo completo', async () => {
    const ana = await makeRegisteredUser();
    const cycle = await makeCycle(
      { id: ana.workspaceId },
      {
        start_date: '2026-12-05',
        end_date: '2027-01-04',
        status: 'closed',
        label: 'dez-26-jan-27',
      },
    );

    const { items } = (await list(ana, ana.workspaceId)).json<{ items: CycleItem[] }>();

    expect(items).toEqual([
      {
        id: cycle.id,
        label: 'dez-26-jan-27',
        reference_month: '2026-12-01',
        start_date: '2026-12-05',
        end_date: '2027-01-04',
        status: 'closed',
        notes: null,
        created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
        closed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
      },
    ]);
  });

  it('ordena por reference_month decrescente (mais novo primeiro)', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await addCycles(ws, ['2026-10', 'closed'], ['2026-12', 'planned'], ['2026-11', 'open']);

    const { items } = (await list(ana, ana.workspaceId)).json<{ items: CycleItem[] }>();

    expect(months(items)).toEqual(['2026-12-01', '2026-11-01', '2026-10-01']);
  });

  it('status aceita um ou vários valores', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await addCycles(
      ws,
      ['2026-09', 'closed'],
      ['2026-10', 'closed'],
      ['2026-11', 'open'],
      ['2026-12'],
    );

    const one = (await list(ana, ana.workspaceId, '?status=closed')).json<{ items: CycleItem[] }>();
    expect(months(one.items)).toEqual(['2026-10-01', '2026-09-01']);

    const many = (await list(ana, ana.workspaceId, '?status=open&status=planned')).json<{
      items: CycleItem[];
    }>();
    expect(months(many.items)).toEqual(['2026-12-01', '2026-11-01']);
    expect(many.items.map((c) => c.status)).toEqual(['planned', 'open']);
  });

  it('status inválido dá 400', async () => {
    const ana = await makeRegisteredUser();

    const res = await list(ana, ana.workspaceId, '?status=archived');

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
  });

  it('from e to limitam pelo mês de referência, inclusive', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await addCycles(ws, ['2026-08'], ['2026-09'], ['2026-10'], ['2026-11'], ['2026-12']);

    const both = (await list(ana, ana.workspaceId, '?from=2026-09-01&to=2026-11-01')).json<{
      items: CycleItem[];
    }>();
    expect(months(both.items)).toEqual(['2026-11-01', '2026-10-01', '2026-09-01']);

    const from = (await list(ana, ana.workspaceId, '?from=2026-11-01')).json<{
      items: CycleItem[];
    }>();
    expect(months(from.items)).toEqual(['2026-12-01', '2026-11-01']);

    const to = (await list(ana, ana.workspaceId, '?to=2026-09-01')).json<{ items: CycleItem[] }>();
    expect(months(to.items)).toEqual(['2026-09-01', '2026-08-01']);
  });

  it('from/to que não são dia 1 dão 400', async () => {
    const ana = await makeRegisteredUser();

    for (const q of ['?from=2026-12-15', '?to=2026-12-31', '?from=2026-13-01', '?to=dez']) {
      const res = await list(ana, ana.workspaceId, q);
      expect(res.statusCode, q).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('limit corta a lista; sem cursor, pede-se de novo com to', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await addCycles(ws, ['2026-08'], ['2026-09'], ['2026-10'], ['2026-11'], ['2026-12']);

    const first = (await list(ana, ana.workspaceId, '?limit=2')).json<{ items: CycleItem[] }>();
    expect(months(first.items)).toEqual(['2026-12-01', '2026-11-01']);

    const next = (await list(ana, ana.workspaceId, '?limit=2&to=2026-10-01')).json<{
      items: CycleItem[];
    }>();
    expect(months(next.items)).toEqual(['2026-10-01', '2026-09-01']);
  });

  it('limit padrão 24', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const all: [string][] = [];
    for (let i = 0; i < 26; i++) {
      const y = 2025 + Math.floor(i / 12);
      all.push([`${y}-${String((i % 12) + 1).padStart(2, '0')}`]);
    }
    await addCycles(ws, ...all);

    const { items } = (await list(ana, ana.workspaceId)).json<{ items: CycleItem[] }>();

    expect(items).toHaveLength(24);
    expect(items[0]!.reference_month).toBe('2027-02-01');
  });

  it('limit fora de 1 a 120 dá 400', async () => {
    const ana = await makeRegisteredUser();

    for (const q of ['?limit=0', '?limit=121', '?limit=abc', '?limit=1.5']) {
      const res = await list(ana, ana.workspaceId, q);
      expect(res.statusCode, q).toBe(400);
    }
    expect((await list(ana, ana.workspaceId, '?limit=120')).statusCode).toBe(200);
  });

  it('parâmetro desconhecido dá 400', async () => {
    const ana = await makeRegisteredUser();

    const res = await list(ana, ana.workspaceId, '?cursor=abc');

    expect(res.statusCode).toBe(400);
  });

  it('só os ciclos do workspace pedido', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await addCycles({ id: ana.workspaceId }, ['2026-11']);
    await addCycles({ id: bia.workspaceId }, ['2026-12']);

    const { items } = (await list(ana, ana.workspaceId)).json<{ items: CycleItem[] }>();

    expect(months(items)).toEqual(['2026-11-01']);
  });

  it('viewer pode listar; quem não é membro recebe 404', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await addCycles(ws, ['2026-12', 'open']);
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const stranger = await makeUser();

    const asViewer = await list(viewer, ana.workspaceId);
    expect(asViewer.statusCode).toBe(200);
    expect(months(asViewer.json<{ items: CycleItem[] }>().items)).toEqual(['2026-12-01']);

    const asStranger = await list(stranger, ana.workspaceId);
    expect(asStranger.statusCode).toBe(404);
    expect(asStranger.json<{ error: { code: string } }>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
