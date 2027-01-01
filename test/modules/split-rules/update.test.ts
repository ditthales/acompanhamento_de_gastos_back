import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb, asOwnerUnguarded } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface RuleBody {
  id: string;
  name: string;
  method: string;
  archived_at: string | null;
  participants: {
    person_id: string;
    person_name: string;
    percent: number | null;
    income_cents: number | null;
    ratio: number;
  }[];
  reapplied_transactions?: number;
}

interface ErrorBody {
  error: { code: string; details?: Record<string, unknown>[] };
}

describe('PATCH {ws}/split-rules/{id} (BE-043)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const patch = async (user: { id: string }, workspaceId: string, id: string, payload: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${workspaceId}/split-rules/${id}`,
      headers: await login(user),
      payload: payload as object,
    });

  /** Ana ("eu"), a parceira e a regra do casal 900000/600000 (60/40). */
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
      name: 'Casal',
      method: 'income_proportional',
      participants: [
        { person_id: selfId, income_cents: 900000 },
        { person_id: parceira.id, income_cents: 600000 },
      ],
    });
    return { ana, ws, selfId, parceira, rule };
  };

  /** Renda da Ana sobe para 1.200.000: a parceira passa de 40% para 1/3. */
  const novaRenda = (selfId: string, parceiraId: string, extra: object = {}) => ({
    participants: [
      { person_id: selfId, income_cents: 1200000 },
      { person_id: parceiraId, income_cents: 600000 },
    ],
    ...extra,
  });

  /** Lançamento de R$ 100,00 da regra no ciclo, com a parte da parceira (40%) gravada. */
  const lancamento = async (
    ws: { id: string },
    cycle: { id: string; start_date: string },
    ruleId: string,
    parceiraId: string,
    opts: { deleted?: boolean } = {},
  ) => {
    const t = await makeTransaction(ws, {
      cycle,
      amount_cents: 10000,
      split_rule_id: ruleId,
      deleted: opts.deleted ?? false,
    });
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 4000)`,
      [ws.id, t.id, parceiraId],
    );
    return t;
  };

  const shareOf = async (transactionId: string) => {
    const { rows } = await asOwner<{ person_id: string; amount_cents: string }>(
      `SELECT person_id, amount_cents FROM transaction_shares WHERE transaction_id = $1`,
      [transactionId],
    );
    return rows.map((r) => [r.person_id, Number(r.amount_cents)]);
  };

  const ciclos = async (ws: { id: string }) => ({
    fechado: await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    }),
    aberto: await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    }),
    planejado: await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' }),
  });

  // Teste 1 da issue
  it('trocar a renda 900000 → 1200000 sem reaplicar: partes existentes iguais', async () => {
    const { ana, ws, selfId, parceira, rule } = await setup();
    const { aberto, planejado } = await ciclos(ws);
    const a = await lancamento(ws, aberto, rule.id, parceira.id);
    const p = await lancamento(ws, planejado, rule.id, parceira.id);

    const res = await patch(ana, ana.workspaceId, rule.id, novaRenda(selfId, parceira.id));

    expect(res.statusCode).toBe(200);
    const body = res.json<RuleBody>();
    expect(body).not.toHaveProperty('reapplied_transactions');
    expect(body.participants.map((x) => [x.person_name, x.income_cents, x.ratio])).toEqual([
      ['Ana', 1200000, 0.666667],
      ['Parceira', 600000, 0.333333],
    ]);
    expect(await shareOf(a.id)).toEqual([[parceira.id, 4000]]);
    expect(await shareOf(p.id)).toEqual([[parceira.id, 4000]]);
  });

  // Teste 2 da issue
  it('com reaplicar: mudam os lançamentos dos ciclos open e planned, o do closed não', async () => {
    const { ana, ws, selfId, parceira, rule } = await setup();
    const { fechado, aberto, planejado } = await ciclos(ws);
    const f = await lancamento(ws, fechado, rule.id, parceira.id);
    const a = await lancamento(ws, aberto, rule.id, parceira.id);
    const p = await lancamento(ws, planejado, rule.id, parceira.id);
    const excluido = await lancamento(ws, aberto, rule.id, parceira.id, { deleted: true });

    const res = await patch(
      ana,
      ana.workspaceId,
      rule.id,
      novaRenda(selfId, parceira.id, { reapply_to_open_cycles: true }),
    );

    expect(res.statusCode).toBe(200);
    expect(res.json<RuleBody>().reapplied_transactions).toBe(2);
    // 10000 × 1/3 = 3333,33 → 3333
    expect(await shareOf(a.id)).toEqual([[parceira.id, 3333]]);
    expect(await shareOf(p.id)).toEqual([[parceira.id, 3333]]);
    expect(await shareOf(f.id)).toEqual([[parceira.id, 4000]]);
    expect(await shareOf(excluido.id)).toEqual([[parceira.id, 4000]]);
  });

  it('reaplicar não mexe em lançamentos de outra regra ou sem regra', async () => {
    const { ana, ws, selfId, parceira, rule } = await setup();
    const outra = await makeSplitRule(ws, {
      name: 'Outra',
      method: 'equal',
      participants: [{ person_id: selfId }, { person_id: parceira.id }],
    });
    const { aberto } = await ciclos(ws);
    const daOutra = await lancamento(ws, aberto, outra.id, parceira.id);

    const res = await patch(ana, ana.workspaceId, rule.id, { reapply_to_open_cycles: true });

    expect(res.json<RuleBody>().reapplied_transactions).toBe(0);
    expect(await shareOf(daOutra.id)).toEqual([[parceira.id, 4000]]);
  });

  it('reaplicar com "100% Mãe": a parte vai inteira para a mãe e some a da parceira', async () => {
    const { ana, ws, parceira, rule } = await setup();
    const mae = await makePerson(ws, { name: 'Mãe' });
    const { aberto } = await ciclos(ws);
    const a = await lancamento(ws, aberto, rule.id, parceira.id);

    const res = await patch(ana, ana.workspaceId, rule.id, {
      method: 'percent',
      participants: [{ person_id: mae.id, percent: 100 }],
      reapply_to_open_cycles: true,
    });

    expect(res.statusCode).toBe(200);
    expect(await shareOf(a.id)).toEqual([[mae.id, 10000]]);
  });

  // Teste 3 da issue
  it('trocar method para equal com participantes válidos → 200; sem participantes → 400', async () => {
    const { ana, selfId, parceira, rule } = await setup();

    const sem = await patch(ana, ana.workspaceId, rule.id, { method: 'equal' });
    expect(sem.statusCode).toBe(400);
    expect(sem.json<ErrorBody>().error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ field: 'participants', issue: 'required when method changes' }],
    });

    const com = await patch(ana, ana.workspaceId, rule.id, {
      method: 'equal',
      participants: [{ person_id: selfId }, { person_id: parceira.id, income_cents: 5 }],
    });
    expect(com.statusCode).toBe(200);
    const body = com.json<RuleBody>();
    expect(body.method).toBe('equal');
    expect(body.participants.map((x) => [x.income_cents, x.percent, x.ratio])).toEqual([
      [null, null, 0.5],
      [null, null, 0.5],
    ]);
  });

  it('mesmo method sem participantes é aceito (só troca o que veio)', async () => {
    const { ana, rule } = await setup();

    const res = await patch(ana, ana.workspaceId, rule.id, {
      method: 'income_proportional',
      name: '  Casal 2027  ',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<RuleBody>()).toMatchObject({
      name: 'Casal 2027',
      method: 'income_proportional',
    });
    expect(res.json<RuleBody>().participants).toHaveLength(2);
  });

  // Teste 4 da issue
  it.each([
    [
      'percent_sum',
      (self: string, p: string) => ({
        method: 'percent',
        participants: [
          { person_id: self, percent: 60 },
          { person_id: p, percent: 30 },
        ],
      }),
      [{ field: 'participants', issue: 'percent_sum', sum: 90 }],
    ],
    [
      'income_missing (método atual)',
      (self: string, p: string) => ({
        participants: [{ person_id: self, income_cents: 100 }, { person_id: p }],
      }),
      [{ field: 'participants.1.income_cents', issue: 'income_missing' }],
    ],
    [
      'self_required + min_participants',
      (_self: string, p: string) => ({ participants: [{ person_id: p, income_cents: 1 }] }),
      [
        { field: 'participants', issue: 'min_participants', min: 2 },
        { field: 'participants', issue: 'self_required' },
      ],
    ],
  ])('participantes inválidos (%s) → 422 BUSINESS_RULE e nada muda', async (_l, body, details) => {
    const { ana, selfId, parceira, rule } = await setup();

    const res = await patch(ana, ana.workspaceId, rule.id, body(selfId, parceira.id));

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({ code: 'BUSINESS_RULE', details });
    const { rows } = await asOwner(
      `SELECT method::text, income_cents::int FROM split_rule_participants sp
         JOIN split_rules r ON r.id = sp.split_rule_id WHERE r.id = $1 ORDER BY income_cents`,
      [rule.id],
    );
    expect(rows).toEqual([
      { method: 'income_proportional', income_cents: 600000 },
      { method: 'income_proportional', income_cents: 900000 },
    ]);
  });

  it('pessoa de outro workspace → 422 INVALID_REFERENCE; arquivada → person_archived', async () => {
    const { ana, ws, selfId, rule } = await setup();
    const bruno = await makeUser();
    const other = await makeWorkspace(bruno, 'Outro');
    const alheia = await makePerson(other, { name: 'Alheia' });
    const antiga = await makePerson(ws, { name: 'Antiga', archived: true });

    const ref = await patch(ana, ana.workspaceId, rule.id, {
      participants: [
        { person_id: selfId, income_cents: 1 },
        { person_id: alheia.id, income_cents: 1 },
      ],
    });
    expect(ref.statusCode).toBe(422);
    expect(ref.json<ErrorBody>().error).toMatchObject({
      code: 'INVALID_REFERENCE',
      details: [{ field: 'participants.1.person_id', issue: 'not_found' }],
    });

    const arch = await patch(ana, ana.workspaceId, rule.id, {
      participants: [
        { person_id: selfId, income_cents: 1 },
        { person_id: antiga.id, income_cents: 1 },
      ],
    });
    expect(arch.json<ErrorBody>().error.details).toEqual([
      { field: 'participants.1.person_id', issue: 'person_archived' },
    ]);
  });

  it('archived: false desarquiva; archived: true → 400', async () => {
    const { ana, ws, selfId } = await setup();
    const antiga = await makeSplitRule(ws, {
      name: 'Antiga',
      method: 'equal',
      archived: true,
      participants: [{ person_id: selfId }],
    });

    const bad = await patch(ana, ana.workspaceId, antiga.id, { archived: true });
    expect(bad.statusCode).toBe(400);

    const res = await patch(ana, ana.workspaceId, antiga.id, { archived: false });
    expect(res.statusCode).toBe(200);
    expect(res.json<RuleBody>().archived_at).toBeNull();
  });

  it('{} devolve a regra como está', async () => {
    const { ana, rule } = await setup();

    const res = await patch(ana, ana.workspaceId, rule.id, {});

    expect(res.statusCode).toBe(200);
    expect(res.json<RuleBody>()).toMatchObject({ id: rule.id, name: 'Casal' });
  });

  it.each([
    ['pessoa repetida', 'dup'],
    ['nome vazio', { name: '' }],
    ['reapply não booleano', { reapply_to_open_cycles: 'sim' }],
    ['campo desconhecido', { foo: 1 }],
  ])('%s → 400 VALIDATION_ERROR', async (_label, change) => {
    const { ana, selfId, rule } = await setup();
    const body =
      change === 'dup'
        ? { participants: [{ person_id: selfId }, { person_id: selfId }] }
        : (change as object);

    const res = await patch(ana, ana.workspaceId, rule.id, body);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
  });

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
      const res = await patch(ana, ana.workspaceId, id, { name: 'X' });
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
  });

  it('editor edita; viewer 403; não membro 404 WORKSPACE_NOT_FOUND', async () => {
    const { ana, ws, rule } = await setup();
    const editor = await makeUser();
    const viewer = await makeUser();
    const stranger = await makeUser();
    await addMember(ws, editor, 'editor');
    await addMember(ws, viewer, 'viewer');

    expect((await patch(editor, ana.workspaceId, rule.id, { name: 'E' })).statusCode).toBe(200);
    const forbidden = await patch(viewer, ana.workspaceId, rule.id, { name: 'V' });
    expect(forbidden.statusCode).toBe(403);
    const hidden = await patch(stranger, ana.workspaceId, rule.id, { name: 'S' });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
