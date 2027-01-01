import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makeCycle,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

interface CategoryBody {
  id: string;
  parent_id: string | null;
  archived_at: string | null;
}

interface ErrorBody {
  error: { code: string };
}

describe('DELETE {ws}/categories/{id} (BE-038)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const archive = async (user: { id: string }, workspaceId: string, id: string) =>
    app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${workspaceId}/categories/${id}`,
      headers: await login(user),
    });

  const list = async (user: { id: string }, workspaceId: string, query = '') =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${workspaceId}/categories${query}`,
        headers: await login(user),
      })
    ).json<{ items: CategoryBody[] }>().items;

  const archivedAt = async (id: string) => {
    const { rows } = await asOwner<{ archived_at: Date | null }>(
      `SELECT archived_at FROM categories WHERE id = $1`,
      [id],
    );
    return rows[0]!.archived_at;
  };

  /** Categoria padrão do workspace (criada no cadastro) pelo código. */
  const defaultCategory = async (workspaceId: string, code: string) => {
    const { rows } = await asOwner<{ id: string }>(
      `SELECT id FROM categories WHERE workspace_id = $1 AND code = $2`,
      [workspaceId, code],
    );
    return rows[0]!;
  };

  /** "Transporte" (padrão) com as subcategorias "Gasolina" e "Uber". */
  const transporte = async (workspaceId: string) => {
    const ws = { id: workspaceId };
    const t = await defaultCategory(workspaceId, 'T');
    const gas = await makeCategory(ws, { name: 'Gasolina', parent_id: t.id });
    const uber = await makeCategory(ws, { name: 'Uber', code: 'TU', parent_id: t.id });
    return { t, gas, uber };
  };

  it('teste 1: arquivar Transporte arquiva Gasolina e Uber; o GET padrão não mostra nenhuma', async () => {
    const ana = await makeRegisteredUser();
    const { t, gas, uber } = await transporte(ana.workspaceId);

    const res = await archive(ana, ana.workspaceId, t.id);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    for (const id of [t.id, gas.id, uber.id]) expect(await archivedAt(id)).not.toBeNull();

    const ids = (await list(ana, ana.workspaceId)).map((c) => c.id);
    expect(ids).not.toContain(t.id);
    expect(ids).not.toContain(gas.id);
    expect(ids).not.toContain(uber.id);

    const all = await list(ana, ana.workspaceId, '?include_archived=true');
    const archived = all.filter((c) => [t.id, gas.id, uber.id].includes(c.id));
    expect(archived).toHaveLength(3);
    for (const c of archived) expect(c.archived_at).not.toBeNull();
  });

  it('teste 2: arquivar uma subcategoria não mexe no pai nem na irmã', async () => {
    const ana = await makeRegisteredUser();
    const { t, gas, uber } = await transporte(ana.workspaceId);

    expect((await archive(ana, ana.workspaceId, uber.id)).statusCode).toBe(204);

    expect(await archivedAt(uber.id)).not.toBeNull();
    expect(await archivedAt(t.id)).toBeNull();
    expect(await archivedAt(gas.id)).toBeNull();
  });

  it('teste 3: lançamento antigo continua na categoria arquivada; os totais do ciclo a mostram', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    const cycle = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const t1 = await makeTransaction(ws, { cycle, category_id: cf.id, amount_cents: 4500 });
    await makeTransaction(ws, { cycle, category_id: cf.id, amount_cents: 5500 });

    expect((await archive(ana, ana.workspaceId, cf.id)).statusCode).toBe(204);

    const { rows: tx } = await asOwner<{ category_id: string }>(
      `SELECT category_id FROM transactions WHERE id = $1`,
      [t1.id],
    );
    expect(tx[0]!.category_id).toBe(cf.id);

    const { rows: totals } = await asOwner<{
      name: string;
      archived: boolean;
      amount_cents: string;
    }>(
      `SELECT c.name, c.archived_at IS NOT NULL AS archived, t.amount_cents::text
         FROM cycle_category_totals t
         JOIN categories c ON c.workspace_id = t.workspace_id AND c.id = t.category_id
        WHERE t.cycle_id = $1`,
      [cycle.id],
    );
    expect(totals).toEqual([{ name: 'Comer fora', archived: true, amount_cents: '10000' }]);
  });

  it('teste 4: categoria de outro workspace ou inexistente: 404 NOT_FOUND, nada muda', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const biaCf = await defaultCategory(bia.workspaceId, 'CF');

    const other = await archive(ana, ana.workspaceId, biaCf.id);
    expect(other.statusCode).toBe(404);
    expect(other.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    expect(await archivedAt(biaCf.id)).toBeNull();

    const missing = await archive(ana, ana.workspaceId, randomUUID());
    expect(missing.statusCode).toBe(404);
    expect(missing.json<ErrorBody>().error.code).toBe('NOT_FOUND');
  });

  it('já arquivada: 204 de novo, sem trocar o archived_at', async () => {
    const ana = await makeRegisteredUser();
    const { t, uber } = await transporte(ana.workspaceId);
    expect((await archive(ana, ana.workspaceId, uber.id)).statusCode).toBe(204);
    const uberAt = await archivedAt(uber.id);
    expect((await archive(ana, ana.workspaceId, t.id)).statusCode).toBe(204);
    const tAt = await archivedAt(t.id);

    expect((await archive(ana, ana.workspaceId, t.id)).statusCode).toBe(204);
    expect((await archive(ana, ana.workspaceId, uber.id)).statusCode).toBe(204);

    expect(await archivedAt(t.id)).toEqual(tAt);
    expect(await archivedAt(uber.id)).toEqual(uberAt);
  });

  it('parcelamento e recorrente ativos não impedem; eles continuam com a categoria', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    const card = await makeAccount(ws, { name: 'Cartão' });
    await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' });
    const { rows: plan } = await asOwner<{ id: string }>(
      `INSERT INTO installment_plans (workspace_id, account_id, category_id, description,
                                      installment_amount_cents, installments_count,
                                      first_reference_month)
       VALUES ($1, $2, $3, 'Jantar parcelado', 10000, 10, '2026-12-01') RETURNING id`,
      [ws.id, card.id, cf.id],
    );
    const { rows: rec } = await asOwner<{ id: string }>(
      `INSERT INTO recurring_templates (workspace_id, type, description, amount_cents, account_id,
                                        category_id, starts_on_month)
       VALUES ($1, 'expense', 'Delivery', 3990, $2, $3, '2026-01-01') RETURNING id`,
      [ws.id, card.id, cf.id],
    );

    expect((await archive(ana, ana.workspaceId, cf.id)).statusCode).toBe(204);

    expect(await archivedAt(cf.id)).not.toBeNull();
    const { rows } = await asOwner<{ category_id: string }>(
      `SELECT category_id FROM installment_plans WHERE id = $1
       UNION ALL
       SELECT category_id FROM recurring_templates WHERE id = $2`,
      [plan[0]!.id, rec[0]!.id],
    );
    expect(rows.map((r) => r.category_id)).toEqual([cf.id, cf.id]);
  });

  it('libera o código: uma nova categoria ativa pode usar o código da arquivada', async () => {
    const ana = await makeRegisteredUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    expect((await archive(ana, ana.workspaceId, cf.id)).statusCode).toBe(204);

    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ana.workspaceId}/categories`,
      headers: await login(ana),
      payload: { name: 'Restaurantes', code: 'CF' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('subcategoria nova embaixo do pai arquivado: 422 archived_reference', async () => {
    const ana = await makeRegisteredUser();
    const { t } = await transporte(ana.workspaceId);
    expect((await archive(ana, ana.workspaceId, t.id)).statusCode).toBe(204);

    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ana.workspaceId}/categories`,
      headers: await login(ana),
      payload: { name: 'Ônibus', parent_id: t.id },
    });
    expect(res.statusCode).toBe(422);
  });

  it('id na URL que não é UUID: 400', async () => {
    const ana = await makeRegisteredUser();
    const res = await archive(ana, ana.workspaceId, 'nao-e-uuid');
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
  });

  it('editor consegue arquivar; viewer recebe 403', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    const caio = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');
    await addMember({ id: ana.workspaceId }, caio, 'viewer');
    const cf = await defaultCategory(ana.workspaceId, 'CF');
    const am = await defaultCategory(ana.workspaceId, 'AM');

    const denied = await archive(caio, ana.workspaceId, am.id);
    expect(denied.statusCode).toBe(403);
    expect(denied.json<ErrorBody>().error.code).toBe('FORBIDDEN');
    expect(await archivedAt(am.id)).toBeNull();

    expect((await archive(bia, ana.workspaceId, cf.id)).statusCode).toBe(204);
    expect(await archivedAt(cf.id)).not.toBeNull();
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const zeca = await makeUser();
    const cf = await defaultCategory(ana.workspaceId, 'CF');

    const res = await archive(zeca, ana.workspaceId, cf.id);
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
    expect(await archivedAt(cf.id)).toBeNull();
  });
});
