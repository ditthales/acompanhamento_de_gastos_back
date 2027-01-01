import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { applyRecurring } from '../../../src/modules/recurring/apply.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, resetDb } from '../../helpers/db.js';
import { makeCycle, makeRecurringTemplate, makeRegisteredUser } from '../../helpers/factories.js';

interface ErrorBody {
  error: { code: string };
}

describe('DELETE {ws}/recurring-templates/{id} (BE-093)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclo dez-26 aberto com o lançamento do condomínio já gerado. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const template = await makeRecurringTemplate(ws, {
      description: 'Condomínio',
      amount_cents: 65000,
      day_of_month: 10,
      starts_on_month: '2026-12-01',
    });
    await apply(ana, ws.id, dec.id);
    return { ana, ws, dec, template };
  };

  const apply = (user: { id: string }, wsId: string, cycleId: string) =>
    asAppUser(user.id, async (tx) => {
      const created = await applyRecurring(tx, { wsId, cycleId });
      await tx.query('COMMIT');
      return created;
    });

  const del = async (user: { id: string }, wsId: string, id: string) =>
    app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${wsId}/recurring-templates/${id}`,
      headers: await login(user),
    });

  const generated = async (templateId: string) =>
    (
      await asOwner<{ cycle_id: string; deleted_at: Date | null }>(
        'SELECT cycle_id, deleted_at FROM transactions WHERE recurring_template_id = $1',
        [templateId],
      )
    ).rows;

  const archivedAt = async (templateId: string) =>
    (
      await asOwner<{ archived_at: Date | null }>(
        'SELECT archived_at FROM recurring_templates WHERE id = $1',
        [templateId],
      )
    ).rows[0]!.archived_at;

  it('arquiva com 204; o lançamento já gerado continua', async () => {
    const s = await setup();

    const res = await del(s.ana, s.ws.id, s.template.id);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await archivedAt(s.template.id)).toBeInstanceOf(Date);
    expect(await generated(s.template.id)).toEqual([{ cycle_id: s.dec.id, deleted_at: null }]);
  });

  it('ciclo criado depois do arquivamento não recebe o item', async () => {
    const s = await setup();
    await del(s.ana, s.ws.id, s.template.id);

    const jan = await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    expect(await apply(s.ana, s.ws.id, jan.id)).toBe(0);

    expect((await generated(s.template.id)).map((r) => r.cycle_id)).toEqual([s.dec.id]);
  });

  it('já arquivado: 204 e a data original fica', async () => {
    const s = await setup();
    await del(s.ana, s.ws.id, s.template.id);
    const first = await archivedAt(s.template.id);

    const res = await del(s.ana, s.ws.id, s.template.id);

    expect(res.statusCode).toBe(204);
    expect(await archivedAt(s.template.id)).toEqual(first);
  });

  it('some da lista padrão e volta com PATCH archived: false', async () => {
    const s = await setup();
    await del(s.ana, s.ws.id, s.template.id);
    const url = `/v1/workspaces/${s.ws.id}/recurring-templates`;
    const headers = await login(s.ana);

    let list = await app.inject({ method: 'GET', url, headers });
    expect(list.json<{ items: unknown[] }>().items).toEqual([]);

    await app.inject({
      method: 'PATCH',
      url: `${url}/${s.template.id}`,
      headers,
      payload: { archived: false },
    });
    list = await app.inject({ method: 'GET', url, headers });
    expect(list.json<{ items: { id: string }[] }>().items.map((t) => t.id)).toEqual([
      s.template.id,
    ]);
  });

  it('modelo inexistente ou de outro workspace dá 404', async () => {
    const s = await setup();
    const other = await makeRegisteredUser();
    const foreign = await makeRecurringTemplate(
      { id: other.workspaceId },
      { starts_on_month: '2026-12-01' },
    );

    const res = await del(s.ana, s.ws.id, foreign.id);

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    expect(await archivedAt(foreign.id)).toBeNull();
  });
});
