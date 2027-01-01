import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { resetDb } from '../../helpers/db.js';
import { addMember, makeCycle, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface CycleDetail {
  id: string;
  label: string;
  reference_month: string;
  start_date: string;
  end_date: string;
  status: string;
  notes: string | null;
  created_at: string;
  closed_at: string | null;
  previous_id: string | null;
  next_id: string | null;
}

describe('GET {ws}/cycles/{id} (BE-053)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = async (user: { id: string }, workspaceId: string, id: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}`,
      headers: await login(user),
    });

  /** Três ciclos (out, nov, dez de 2026), criados fora de ordem. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
      label: 'dez-26-jan-27',
    });
    const oct = await makeCycle(ws, {
      start_date: '2026-10-05',
      end_date: '2026-11-04',
      status: 'closed',
      label: 'out-nov-26',
    });
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
      label: 'nov-dez-26',
    });
    return { ana, ws, oct, nov, dec };
  };

  it('devolve o ciclo completo com os vizinhos', async () => {
    const { ana, oct, nov, dec } = await setup();

    const res = await get(ana, ana.workspaceId, nov.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<CycleDetail>()).toEqual({
      id: nov.id,
      label: 'nov-dez-26',
      reference_month: '2026-11-01',
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
      notes: null,
      created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
      closed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
      previous_id: oct.id,
      next_id: dec.id,
    });
  });

  it('primeiro ciclo tem previous_id null; último tem next_id null', async () => {
    const { ana, oct, nov, dec } = await setup();

    const first = (await get(ana, ana.workspaceId, oct.id)).json<CycleDetail>();
    expect(first).toMatchObject({ previous_id: null, next_id: nov.id });

    const last = (await get(ana, ana.workspaceId, dec.id)).json<CycleDetail>();
    expect(last).toMatchObject({ previous_id: nov.id, next_id: null, closed_at: null });
  });

  it('ciclo único: os dois vizinhos null', async () => {
    const ana = await makeRegisteredUser();
    const only = await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    const res = (await get(ana, ana.workspaceId, only.id)).json<CycleDetail>();

    expect(res).toMatchObject({ id: only.id, previous_id: null, next_id: null });
  });

  it('vizinhos de outro workspace não contam', async () => {
    const { ana, oct, nov, dec } = await setup();
    const bia = await makeRegisteredUser();
    // Ciclos da Bia com meses entre e depois dos da Ana.
    const biaSep = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-09-05', end_date: '2026-10-04' },
    );
    const biaMar = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2027-03-05', end_date: '2027-04-04' },
    );

    const anaNov = (await get(ana, ana.workspaceId, nov.id)).json<CycleDetail>();
    expect(anaNov).toMatchObject({ previous_id: oct.id, next_id: dec.id });
    const anaDec = (await get(ana, ana.workspaceId, dec.id)).json<CycleDetail>();
    expect(anaDec.next_id).toBeNull();
    const biaLast = (await get(bia, bia.workspaceId, biaMar.id)).json<CycleDetail>();
    expect(biaLast).toMatchObject({ previous_id: biaSep.id, next_id: null });
  });

  it('ciclo de outro workspace dá 404 NOT_FOUND', async () => {
    const { ana } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    const res = await get(ana, ana.workspaceId, other.id);

    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('NOT_FOUND');
  });

  it('id inexistente dá 404; id que não é UUID dá 400', async () => {
    const { ana } = await setup();

    expect((await get(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
    const bad = await get(ana, ana.workspaceId, 'abc');
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
  });

  it('/cycles/suggest não cai na rota /cycles/:id', async () => {
    const { ana, dec } = await setup();

    const res = await get(ana, ana.workspaceId, 'suggest?date=2026-12-20');

    expect(res.statusCode).toBe(200);
    expect(res.json<{ reason: string; cycle: { id: string } }>()).toMatchObject({
      reason: 'date_in_cycle',
      cycle: { id: dec.id },
    });
  });

  it('viewer pode ver; quem não é membro recebe 404 WORKSPACE_NOT_FOUND', async () => {
    const { ana, ws, nov } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const stranger = await makeUser();

    expect((await get(viewer, ana.workspaceId, nov.id)).statusCode).toBe(200);
    const res = await get(stranger, ana.workspaceId, nov.id);
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
