import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface ErrorBody {
  error: { code: string; details?: Record<string, unknown>[] };
}

describe('DELETE {ws}/split-rules/{id} (BE-044)', () => {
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
      url: `/v1/workspaces/${workspaceId}/split-rules/${id}`,
      headers: await login(user),
    });

  const listIds = async (user: { id: string }, workspaceId: string, query = '') => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/split-rules${query}`,
      headers: await login(user),
    });
    return res.json<{ items: { id: string }[] }>().items.map((r) => r.id);
  };

  const archivedAt = async (ruleId: string) => {
    const { rows } = await asOwner<{ archived_at: Date | null }>(
      'SELECT archived_at FROM split_rules WHERE id = $1',
      [ruleId],
    );
    return rows[0]!.archived_at;
  };

  /** Ana, a parceira, a regra do casal e um cartão, com ciclo aberto em dezembro/2026. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const { rows } = await asOwner<{ id: string }>(
      `SELECT id FROM people WHERE workspace_id = $1 AND is_self`,
      [ws.id],
    );
    const selfId = rows[0]!.id;
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const rule = await makeSplitRule(ws, {
      name: 'Casal',
      method: 'equal',
      participants: [{ person_id: selfId }, { person_id: parceira.id }],
    });
    const conta = await makeAccount(ws, { name: 'Cartão', kind: 'credit_card' });
    const cycle = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    return { ana, ws, selfId, parceira, rule, conta, cycle };
  };

  /** Parcelamento direto no banco (o módulo de parcelamentos é do M5). */
  const makePlan = async (
    workspaceId: string,
    accountId: string,
    ruleId: string,
    plan: { first: string; count: number; cancelled?: boolean },
  ) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO installment_plans (workspace_id, account_id, split_rule_id, description,
                                      installment_amount_cents, installments_count,
                                      first_reference_month, cancelled_at)
       VALUES ($1, $2, $3, 'Geladeira', 10000, $4, $5, CASE WHEN $6 THEN now() END)
       RETURNING id`,
      [workspaceId, accountId, ruleId, plan.count, plan.first, plan.cancelled ?? false],
    );
    return rows[0]!.id;
  };

  /** Recorrente direto no banco (o módulo de recorrentes é do M5). */
  const makeRecurring = async (
    workspaceId: string,
    ruleId: string,
    rec: { starts: string; ends?: string | null; archived?: boolean },
  ) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO recurring_templates (workspace_id, type, description, amount_cents,
                                        split_rule_id, starts_on_month, ends_on_month, archived_at)
       VALUES ($1, 'expense', 'Streaming', 3990, $2, $3, $4, CASE WHEN $5 THEN now() END)
       RETURNING id`,
      [workspaceId, ruleId, rec.starts, rec.ends ?? null, rec.archived ?? false],
    );
    return rows[0]!.id;
  };

  // Teste 1 da issue
  it('regra sem uso → 204 e some da lista (aparece com include_archived)', async () => {
    const { ana, rule } = await setup();

    const res = await archive(ana, ana.workspaceId, rule.id);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await archivedAt(rule.id)).not.toBeNull();
    expect(await listIds(ana, ana.workspaceId)).toEqual([]);
    expect(await listIds(ana, ana.workspaceId, '?include_archived=true')).toEqual([rule.id]);
  });

  // Teste 2 da issue
  it('usada por recorrente ativo → 422 rule_in_use com o id em recurring_template_ids', async () => {
    const { ana, rule } = await setup();
    const rec = await makeRecurring(ana.workspaceId, rule.id, { starts: '2026-01-01' });

    const res = await archive(ana, ana.workspaceId, rule.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ issue: 'rule_in_use', installment_plan_ids: [], recurring_template_ids: [rec] }],
    });
    expect(await archivedAt(rule.id)).toBeNull();
  });

  it('usada por parcelamento ativo (e recorrente) → 422 com os dois ids', async () => {
    const { ana, conta, rule } = await setup();
    const plan = await makePlan(ana.workspaceId, conta.id, rule.id, {
      first: '2026-10-01',
      count: 3, // última parcela em dez/2026, o mês atual
    });
    const rec = await makeRecurring(ana.workspaceId, rule.id, {
      starts: '2026-01-01',
      ends: '2026-12-01',
    });

    const res = await archive(ana, ana.workspaceId, rule.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { issue: 'rule_in_use', installment_plan_ids: [plan], recurring_template_ids: [rec] },
    ]);
  });

  // Teste 3 da issue
  it('usada só por plano cancelado, plano terminado e recorrentes inativos → 204', async () => {
    const { ana, conta, rule } = await setup();
    await makePlan(ana.workspaceId, conta.id, rule.id, {
      first: '2026-12-01',
      count: 10,
      cancelled: true,
    });
    await makePlan(ana.workspaceId, conta.id, rule.id, { first: '2026-01-01', count: 3 });
    await makeRecurring(ana.workspaceId, rule.id, { starts: '2026-01-01', archived: true });
    await makeRecurring(ana.workspaceId, rule.id, { starts: '2026-01-01', ends: '2026-11-01' });

    const res = await archive(ana, ana.workspaceId, rule.id);

    expect(res.statusCode).toBe(204);
    expect(await archivedAt(rule.id)).not.toBeNull();
  });

  // Teste 4 da issue
  it('arquivar de novo → 204 sem trocar o archived_at', async () => {
    const { ana, rule } = await setup();
    await archive(ana, ana.workspaceId, rule.id);
    const first = await archivedAt(rule.id);

    const res = await archive(ana, ana.workspaceId, rule.id);

    expect(res.statusCode).toBe(204);
    expect(await archivedAt(rule.id)).toEqual(first);
  });

  it('lançamentos antigos mantêm o split_rule_id e as partes', async () => {
    const { ana, ws, parceira, rule, cycle } = await setup();
    const t = await makeTransaction(ws, { cycle, amount_cents: 1000, split_rule_id: rule.id });
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 500)`,
      [ws.id, t.id, parceira.id],
    );

    expect((await archive(ana, ana.workspaceId, rule.id)).statusCode).toBe(204);

    const { rows } = await asOwner<{ split_rule_id: string; shares: number }>(
      `SELECT t.split_rule_id,
              (SELECT count(*)::int FROM transaction_shares s WHERE s.transaction_id = t.id) AS shares
         FROM transactions t WHERE t.id = $1`,
      [t.id],
    );
    expect(rows[0]).toEqual({ split_rule_id: rule.id, shares: 1 });
  });

  it('PATCH archived: false desarquiva depois', async () => {
    const { ana, rule } = await setup();
    await archive(ana, ana.workspaceId, rule.id);

    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${ana.workspaceId}/split-rules/${rule.id}`,
      headers: await login(ana),
      payload: { archived: false },
    });

    expect(res.statusCode).toBe(200);
    expect(await listIds(ana, ana.workspaceId)).toEqual([rule.id]);
  });

  it('regra de outro workspace ou inexistente → 404 NOT_FOUND; id inválido → 400', async () => {
    const { ana } = await setup();
    const bruno = await makeUser();
    const other = await makeWorkspace(bruno, 'Outro');
    const pessoa = await makePerson(other, { name: 'Pessoa' });
    const alheia = await makeSplitRule(other, {
      name: 'Do outro',
      method: 'equal',
      participants: [{ person_id: pessoa.id }],
    });

    for (const id of [alheia.id, randomUUID()]) {
      const res = await archive(ana, ana.workspaceId, id);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
    expect(await archivedAt(alheia.id)).toBeNull();

    expect((await archive(ana, ana.workspaceId, 'nao-e-uuid')).statusCode).toBe(400);
  });

  it('editor arquiva; viewer 403; não membro 404 WORKSPACE_NOT_FOUND', async () => {
    const { ana, ws, selfId, rule } = await setup();
    const outra = await makeSplitRule(ws, {
      name: 'Outra',
      method: 'equal',
      participants: [{ person_id: selfId }],
    });
    const editor = await makeUser();
    const viewer = await makeUser();
    const stranger = await makeUser();
    await addMember(ws, editor, 'editor');
    await addMember(ws, viewer, 'viewer');

    expect((await archive(editor, ana.workspaceId, rule.id)).statusCode).toBe(204);

    const forbidden = await archive(viewer, ana.workspaceId, outra.id);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json<ErrorBody>().error.code).toBe('FORBIDDEN');

    const hidden = await archive(stranger, ana.workspaceId, outra.id);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
    expect(await archivedAt(outra.id)).toBeNull();
  });
});
