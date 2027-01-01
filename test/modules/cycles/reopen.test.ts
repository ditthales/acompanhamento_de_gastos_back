import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeCycle, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface CycleBody {
  id: string;
  label: string;
  status: string;
  closed_at: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { issue: string; field?: string }[] };
}

describe('POST {ws}/cycles/{id}/reopen (BE-057)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = async (user: { id: string }, workspaceId: string, id: string, action: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}/${action}`,
      headers: await login(user),
    });
  const reopen = (user: { id: string }, workspaceId: string, id: string) =>
    post(user, workspaceId, id, 'reopen');

  const statusOf = async (id: string) =>
    (
      await asOwner<{ status: string; closed_at: Date | null }>(
        `SELECT status::text, closed_at FROM cycles WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  /** nov-26 fechado, dez-26 aberto (o atual) e jan-27 planejado. */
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
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    return { ana, ws, nov, dec, jan };
  };

  it('closed: 200, volta a planned com closed_at null; o ciclo atual não muda', async () => {
    const { ana, nov, dec } = await setup();

    const res = await reopen(ana, ana.workspaceId, nov.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<CycleBody>()).toMatchObject({
      id: nov.id,
      label: '2026-11',
      status: 'planned',
      closed_at: null,
    });
    expect(await statusOf(nov.id)).toEqual({ status: 'planned', closed_at: null });
    expect((await statusOf(dec.id)).status).toBe('open');
  });

  it('reaberto aceita escrita de novo: datas do ciclo deixam de dar 409 CYCLE_CLOSED', async () => {
    const { ana, nov } = await setup();
    const patch = async () =>
      app.inject({
        method: 'PATCH',
        url: `/v1/workspaces/${ana.workspaceId}/cycles/${nov.id}`,
        headers: await login(ana),
        payload: { end_date: '2026-12-03' },
      });

    const before = await patch();
    expect(before.statusCode).toBe(409);
    expect(before.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');

    expect((await reopen(ana, ana.workspaceId, nov.id)).statusCode).toBe(200);

    const after = await patch();
    expect(after.statusCode).toBe(200);
    expect(after.json<{ end_date: string }>().end_date).toBe('2026-12-03');
  });

  it('open ou planned: 422 BUSINESS_RULE not_closed e nada muda', async () => {
    const { ana, dec, jan } = await setup();

    for (const c of [dec, jan]) {
      const res = await reopen(ana, ana.workspaceId, c.id);
      expect(res.statusCode, c.status).toBe(422);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'BUSINESS_RULE',
        details: [{ issue: 'not_closed' }],
      });
      expect((await statusOf(c.id)).status).toBe(c.status);
    }
  });

  it('reabrir duas vezes: a segunda dá 422 not_closed', async () => {
    const { ana, nov } = await setup();

    expect((await reopen(ana, ana.workspaceId, nov.id)).statusCode).toBe(200);
    const res = await reopen(ana, ana.workspaceId, nov.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([{ issue: 'not_closed' }]);
  });

  it('fechar de novo (BE-056) funciona: closed com closed_at novo', async () => {
    const { ana, nov } = await setup();
    expect((await reopen(ana, ana.workspaceId, nov.id)).statusCode).toBe(200);

    const res = await post(ana, ana.workspaceId, nov.id, 'close');

    expect(res.statusCode).toBe(200);
    expect(res.json<{ cycle: CycleBody }>().cycle).toMatchObject({ status: 'closed' });
    const after = await statusOf(nov.id);
    expect(after.status).toBe('closed');
    expect(after.closed_at).toBeInstanceOf(Date);
  });

  it('ciclo de outro workspace ou inexistente: 404', async () => {
    const { ana } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-11-05', end_date: '2026-12-04', status: 'closed' },
    );

    expect((await reopen(ana, ana.workspaceId, other.id)).statusCode).toBe(404);
    expect((await reopen(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
    expect((await statusOf(other.id)).status).toBe('closed');
  });

  it('viewer não pode: 403', async () => {
    const { ana, ws, nov } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await reopen(viewer, ana.workspaceId, nov.id)).statusCode).toBe(403);
    expect((await statusOf(nov.id)).status).toBe('closed');
  });
});
