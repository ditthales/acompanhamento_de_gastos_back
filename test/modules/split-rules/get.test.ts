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
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface SplitRuleDetail {
  id: string;
  name: string;
  method: string;
  archived_at: string | null;
  participants: { person_id: string; person_name: string; ratio: number }[];
  usage: { installment_plans: number; recurring_templates: number };
}

interface ErrorBody {
  error: { code: string; details?: { field?: string }[] };
}

describe('GET {ws}/split-rules/{id} (BE-042)', () => {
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
      url: `/v1/workspaces/${workspaceId}/split-rules/${id}`,
      headers: await login(user),
    });

  /** Ana, a parceira, a regra do casal e um cartão, com ciclo aberto em dezembro/2026. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const { rows } = await asOwner<{ id: string }>(
      `UPDATE people SET name = 'Ana' WHERE workspace_id = $1 AND is_self RETURNING id`,
      [ws.id],
    );
    const selfId = rows[0]!.id;
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const rule = await makeSplitRule(ws, {
      name: 'Casal proporcional à renda',
      method: 'income_proportional',
      participants: [
        { person_id: selfId, income_cents: 900000 },
        { person_id: parceira.id, income_cents: 600000 },
      ],
    });
    const conta = await makeAccount(ws, { name: 'Cartão', kind: 'credit_card' });
    return { ana, ws, selfId, parceira, rule, conta };
  };

  /** Ciclo aberto de dezembro/2026: o "mês atual" dos testes é 2026-12-01. */
  const openDecember = (workspaceId: string) =>
    makeCycle(
      { id: workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' },
    );

  /** Parcelamento direto no banco (o módulo de parcelamentos é do M5). */
  const makePlan = async (
    workspaceId: string,
    accountId: string,
    ruleId: string | null,
    plan: { first: string; count: number; cancelled?: boolean },
  ) => {
    await asOwner(
      `INSERT INTO installment_plans (workspace_id, account_id, split_rule_id, description,
                                      installment_amount_cents, installments_count,
                                      first_reference_month, cancelled_at)
       VALUES ($1, $2, $3, 'Geladeira', 10000, $4, $5, CASE WHEN $6 THEN now() END)`,
      [workspaceId, accountId, ruleId, plan.count, plan.first, plan.cancelled ?? false],
    );
  };

  /** Recorrente direto no banco (o módulo de recorrentes é do M5). */
  const makeRecurring = async (
    workspaceId: string,
    ruleId: string | null,
    rec: { starts: string; ends?: string | null; archived?: boolean },
  ) => {
    await asOwner(
      `INSERT INTO recurring_templates (workspace_id, type, description, amount_cents,
                                        split_rule_id, starts_on_month, ends_on_month, archived_at)
       VALUES ($1, 'expense', 'Streaming', 3990, $2, $3, $4, CASE WHEN $5 THEN now() END)`,
      [workspaceId, ruleId, rec.starts, rec.ends ?? null, rec.archived ?? false],
    );
  };

  it('devolve a regra no formato do GET da lista, com usage zerado', async () => {
    const { ana, selfId, parceira, rule } = await setup();

    const res = await get(ana, ana.workspaceId, rule.id);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: rule.id,
      name: 'Casal proporcional à renda',
      method: 'income_proportional',
      archived_at: null,
      participants: [
        {
          person_id: selfId,
          person_name: 'Ana',
          is_self: true,
          percent: null,
          income_cents: 900000,
          ratio: 0.6,
        },
        {
          person_id: parceira.id,
          person_name: 'Parceira',
          is_self: false,
          percent: null,
          income_cents: 600000,
          ratio: 0.4,
        },
      ],
      usage: { installment_plans: 0, recurring_templates: 0 },
    });
  });

  // Teste 1 da issue
  it('usage conta só os ativos: 1 plano ativo, 1 terminado, 1 cancelado, 1 recorrente arquivado', async () => {
    const { ana, rule, conta } = await setup();
    await openDecember(ana.workspaceId);
    await makePlan(ana.workspaceId, conta.id, rule.id, { first: '2026-10-01', count: 6 }); // até abr/27
    await makePlan(ana.workspaceId, conta.id, rule.id, { first: '2026-01-01', count: 3 }); // até mar/26
    await makePlan(ana.workspaceId, conta.id, rule.id, {
      first: '2026-12-01',
      count: 10,
      cancelled: true,
    });
    await makeRecurring(ana.workspaceId, rule.id, { starts: '2026-01-01', archived: true });

    const res = await get(ana, ana.workspaceId, rule.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<SplitRuleDetail>().usage).toEqual({
      installment_plans: 1,
      recurring_templates: 0,
    });
  });

  it('limites do mês atual: plano com última parcela no mês e recorrente que termina no mês contam', async () => {
    const { ana, rule, conta } = await setup();
    await openDecember(ana.workspaceId);
    await makePlan(ana.workspaceId, conta.id, rule.id, { first: '2026-09-01', count: 4 }); // dez/26
    await makePlan(ana.workspaceId, conta.id, rule.id, { first: '2026-09-01', count: 3 }); // nov/26
    await makeRecurring(ana.workspaceId, rule.id, { starts: '2026-01-01' }); // sem fim
    await makeRecurring(ana.workspaceId, rule.id, { starts: '2026-01-01', ends: '2026-12-01' });
    await makeRecurring(ana.workspaceId, rule.id, { starts: '2026-01-01', ends: '2026-11-01' });
    await makeRecurring(ana.workspaceId, rule.id, { starts: '2027-03-01' }); // futuro

    const res = await get(ana, ana.workspaceId, rule.id);

    expect(res.json<SplitRuleDetail>().usage).toEqual({
      installment_plans: 1,
      recurring_templates: 3,
    });
  });

  it('não conta parcelamentos e recorrentes de outra regra ou sem regra', async () => {
    const { ana, ws, selfId, rule, conta } = await setup();
    const outra = await makeSplitRule(ws, {
      name: 'Outra',
      method: 'equal',
      participants: [{ person_id: selfId }],
    });
    await openDecember(ana.workspaceId);
    await makePlan(ana.workspaceId, conta.id, outra.id, { first: '2026-12-01', count: 2 });
    await makePlan(ana.workspaceId, conta.id, null, { first: '2026-12-01', count: 2 });
    await makeRecurring(ana.workspaceId, outra.id, { starts: '2026-01-01' });
    await makeRecurring(ana.workspaceId, null, { starts: '2026-01-01' });

    expect((await get(ana, ana.workspaceId, rule.id)).json<SplitRuleDetail>().usage).toEqual({
      installment_plans: 0,
      recurring_templates: 0,
    });
    expect((await get(ana, ana.workspaceId, outra.id)).json<SplitRuleDetail>().usage).toEqual({
      installment_plans: 1,
      recurring_templates: 1,
    });
  });

  it('sem ciclo aberto, o mês atual é o mês corrente', async () => {
    const { ana, rule, conta } = await setup();
    const { rows } = await asOwner<{ month: string }>(
      `SELECT to_char(date_trunc('month', now() AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM-DD')
                AS month`,
    );
    const month = rows[0]!.month;
    await makePlan(ana.workspaceId, conta.id, rule.id, { first: month, count: 1 }); // só este mês
    await makeRecurring(ana.workspaceId, rule.id, { starts: month, ends: month });

    expect((await get(ana, ana.workspaceId, rule.id)).json<SplitRuleDetail>().usage).toEqual({
      installment_plans: 1,
      recurring_templates: 1,
    });
  });

  it('regra arquivada também é devolvida, com archived_at', async () => {
    const { ana, ws, selfId } = await setup();
    const antiga = await makeSplitRule(ws, {
      name: 'Antiga',
      method: 'equal',
      archived: true,
      participants: [{ person_id: selfId }],
    });

    const res = await get(ana, ana.workspaceId, antiga.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<SplitRuleDetail>().archived_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  // Teste 2 da issue
  it('regra de outro workspace ou inexistente → 404 NOT_FOUND', async () => {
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
      const res = await get(ana, ana.workspaceId, id);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
  });

  it('id inválido → 400 VALIDATION_ERROR', async () => {
    const { ana } = await setup();

    const res = await get(ana, ana.workspaceId, 'nao-e-uuid');

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
  });

  it('viewer lê; não membro recebe 404 WORKSPACE_NOT_FOUND', async () => {
    const { ana, ws, rule } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const stranger = await makeUser();

    expect((await get(viewer, ana.workspaceId, rule.id)).statusCode).toBe(200);

    const res = await get(stranger, ana.workspaceId, rule.id);
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
