import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeCycle, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface CycleBody {
  id: string;
  status: string;
  closed_at: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { issue: string; cycle_id?: string }[] };
}

describe('POST {ws}/cycles/{id}/open (BE-055)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const open = async (user: { id: string }, workspaceId: string, id: string, body?: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}/open`,
      headers: await login(user),
      ...(body === undefined ? {} : { payload: body as object }),
    });

  const statusOf = async (id: string) =>
    (
      await asOwner<{ status: string; closed_at: Date | null }>(
        `SELECT status::text, closed_at FROM cycles WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  /** nov-26 fechado, dez-26 com o estado dado e jan-27 planejado. */
  const setup = async (decStatus: 'open' | 'planned' = 'open') => {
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
      status: decStatus,
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    return { ana, ws, nov, dec, jan };
  };

  it('planned sem outro aberto: 200 e fica open (sem corpo)', async () => {
    const { ana, jan } = await setup('planned');

    const res = await open(ana, ana.workspaceId, jan.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<CycleBody>()).toMatchObject({ id: jan.id, status: 'open', closed_at: null });
    expect((await statusOf(jan.id)).status).toBe('open');
  });

  it('com outro aberto, sem close_current: 409 OPEN_CYCLE_EXISTS e nada muda', async () => {
    const { ana, dec, jan } = await setup();

    const res = await open(ana, ana.workspaceId, jan.id, {});

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'OPEN_CYCLE_EXISTS',
      details: [{ issue: 'open_cycle', cycle_id: dec.id }],
    });
    expect((await statusOf(dec.id)).status).toBe('open');
    expect((await statusOf(jan.id)).status).toBe('planned');
  });

  it('com close_current: o anterior fica closed com closed_at e este open', async () => {
    const { ana, dec, jan } = await setup();

    const res = await open(ana, ana.workspaceId, jan.id, { close_current: true });

    expect(res.statusCode).toBe(200);
    expect(res.json<CycleBody>().status).toBe('open');
    const old = await statusOf(dec.id);
    expect(old.status).toBe('closed');
    expect(old.closed_at).toBeInstanceOf(Date);
  });

  it('já open: 200 sem mudança, mesmo com close_current', async () => {
    const { ana, dec } = await setup();

    const res = await open(ana, ana.workspaceId, dec.id, { close_current: true });

    expect(res.statusCode).toBe(200);
    expect(res.json<CycleBody>()).toMatchObject({ id: dec.id, status: 'open' });
    expect((await statusOf(dec.id)).status).toBe('open');
  });

  it('closed: 422 BUSINESS_RULE use_reopen', async () => {
    const { ana, nov } = await setup();

    const res = await open(ana, ana.workspaceId, nov.id, { close_current: true });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ issue: 'use_reopen' }],
    });
    expect((await statusOf(nov.id)).status).toBe('closed');
  });

  it('corpo inválido: 400', async () => {
    const { ana, jan } = await setup('planned');

    for (const body of [{ close_current: 'sim' }, { foo: 1 }]) {
      const res = await open(ana, ana.workspaceId, jan.id, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('ciclo de outro workspace ou inexistente: 404', async () => {
    const { ana } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    expect((await open(ana, ana.workspaceId, other.id)).statusCode).toBe(404);
    expect((await open(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
  });

  it('viewer não pode: 403', async () => {
    const { ana, ws, jan } = await setup('planned');
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await open(viewer, ana.workspaceId, jan.id)).statusCode).toBe(403);
  });
});
