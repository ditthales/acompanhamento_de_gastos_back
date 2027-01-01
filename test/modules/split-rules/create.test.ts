import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makePerson,
  makeRegisteredUser,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface SplitRuleBody {
  id: string;
  name: string;
  method: string;
  archived_at: string | null;
  participants: {
    person_id: string;
    person_name: string;
    is_self: boolean;
    percent: number | null;
    income_cents: number | null;
    ratio: number;
  }[];
}

interface ErrorBody {
  error: { code: string; details?: Record<string, unknown>[] };
}

describe('POST {ws}/split-rules (BE-041)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = async (user: { id: string }, workspaceId: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/split-rules`,
      headers: await login(user),
      payload: payload as object,
    });

  /** Ana com a pessoa "eu" renomeada, a parceira e a mãe. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const { rows } = await asOwner<{ id: string }>(
      `UPDATE people SET name = 'Ana' WHERE workspace_id = $1 AND is_self RETURNING id`,
      [ws.id],
    );
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    return { ana, ws, selfId: rows[0]!.id, parceira, mae };
  };

  const expect422 = async (
    res: Awaited<ReturnType<typeof post>>,
    code: string,
    details: Record<string, unknown>[],
  ) => {
    expect(res.statusCode).toBe(422);
    const { error } = res.json<ErrorBody>();
    expect(error.code).toBe(code);
    expect(error.details).toEqual(details);
    const { rows } = await asOwner('SELECT 1 FROM split_rules');
    expect(rows).toHaveLength(0);
  };

  it('exemplo 1: casal proporcional à renda → 201, Location e ratio 0.6/0.4', async () => {
    const { ana, selfId, parceira } = await setup();

    const res = await post(ana, ana.workspaceId, {
      name: 'Casal proporcional à renda',
      method: 'income_proportional',
      participants: [
        { person_id: selfId, income_cents: 900000 },
        { person_id: parceira.id, income_cents: 600000 },
      ],
    });

    expect(res.statusCode).toBe(201);
    const rule = res.json<SplitRuleBody>();
    expect(res.headers.location).toBe(`/v1/workspaces/${ana.workspaceId}/split-rules/${rule.id}`);
    expect(rule.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rule).toEqual({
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
    });

    const list = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/split-rules`,
      headers: await login(ana),
    });
    expect(list.json<{ items: SplitRuleBody[] }>().items).toEqual([rule]);
  });

  it('exemplo 2: "100% Mãe" só com a mãe a 100 → 201, ratio 1', async () => {
    const { ana, mae } = await setup();

    const res = await post(ana, ana.workspaceId, {
      name: '100% Mãe',
      method: 'percent',
      participants: [{ person_id: mae.id, percent: 100 }],
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<SplitRuleBody>().participants).toEqual([
      {
        person_id: mae.id,
        person_name: 'Mãe',
        is_self: false,
        percent: 100,
        income_cents: null,
        ratio: 1,
      },
    ]);
  });

  it('equal com eu + parceira → 0.5/0.5', async () => {
    const { ana, selfId, parceira } = await setup();

    const res = await post(ana, ana.workspaceId, {
      name: 'Meio a meio',
      method: 'equal',
      participants: [{ person_id: parceira.id }, { person_id: selfId }],
    });

    expect(res.statusCode).toBe(201);
    expect(
      res.json<SplitRuleBody>().participants.map((p) => [p.person_name, p.percent, p.ratio]),
    ).toEqual([
      ['Ana', null, 0.5],
      ['Parceira', null, 0.5],
    ]);
  });

  it('percent com casas decimais somando 100; campo de outro método é gravado como NULL', async () => {
    const { ana, selfId, parceira } = await setup();

    const res = await post(ana, ana.workspaceId, {
      name: '  Um terço  ',
      method: 'percent',
      participants: [
        { person_id: selfId, percent: 33.3333, income_cents: 500 },
        { person_id: parceira.id, percent: 66.6667 },
      ],
    });

    expect(res.statusCode).toBe(201);
    const rule = res.json<SplitRuleBody>();
    expect(rule.name).toBe('Um terço');
    expect(rule.participants.map((p) => [p.percent, p.income_cents, p.ratio])).toEqual([
      [33.3333, null, 0.333333],
      [66.6667, null, 0.666667],
    ]);
  });

  it('id do cliente é usado; id repetido → 409 DUPLICATE_ID', async () => {
    const { ana, selfId, parceira } = await setup();
    const id = randomUUID();
    const body = {
      id,
      name: 'Meio a meio',
      method: 'equal',
      participants: [{ person_id: selfId }, { person_id: parceira.id }],
    };

    const first = await post(ana, ana.workspaceId, body);
    expect(first.statusCode).toBe(201);
    expect(first.json<SplitRuleBody>().id).toBe(id);

    const again = await post(ana, ana.workspaceId, body);
    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().error.code).toBe('DUPLICATE_ID');
  });

  describe('cada issue da tabela', () => {
    it('pessoa inexistente ou de outro workspace → 422 INVALID_REFERENCE', async () => {
      const { ana, selfId } = await setup();
      const bruno = await makeUser();
      const other = await makeWorkspace(bruno, 'Outro');
      const alheia = await makePerson(other, { name: 'Alheia' });

      const res = await post(ana, ana.workspaceId, {
        name: 'X',
        method: 'equal',
        participants: [
          { person_id: selfId },
          { person_id: alheia.id },
          { person_id: randomUUID() },
        ],
      });

      await expect422(res, 'INVALID_REFERENCE', [
        { field: 'participants.1.person_id', issue: 'not_found' },
        { field: 'participants.2.person_id', issue: 'not_found' },
      ]);
    });

    it('person_archived', async () => {
      const { ana, ws, selfId } = await setup();
      const antiga = await makePerson(ws, { name: 'Antiga', archived: true });

      const res = await post(ana, ana.workspaceId, {
        name: 'X',
        method: 'equal',
        participants: [{ person_id: selfId }, { person_id: antiga.id }],
      });

      await expect422(res, 'BUSINESS_RULE', [
        { field: 'participants.1.person_id', issue: 'person_archived' },
      ]);
    });

    it('percent_missing', async () => {
      const { ana, selfId, parceira } = await setup();

      const res = await post(ana, ana.workspaceId, {
        name: 'X',
        method: 'percent',
        participants: [{ person_id: selfId, percent: 100 }, { person_id: parceira.id }],
      });

      await expect422(res, 'BUSINESS_RULE', [
        { field: 'participants.1.percent', issue: 'percent_missing' },
      ]);
    });

    it('income_missing', async () => {
      const { ana, selfId, parceira } = await setup();

      const res = await post(ana, ana.workspaceId, {
        name: 'X',
        method: 'income_proportional',
        participants: [{ person_id: selfId }, { person_id: parceira.id, income_cents: 100 }],
      });

      await expect422(res, 'BUSINESS_RULE', [
        { field: 'participants.0.income_cents', issue: 'income_missing' },
      ]);
    });

    it('percent_sum (fora da tolerância de 0,0001)', async () => {
      const { ana, selfId, parceira } = await setup();

      const res = await post(ana, ana.workspaceId, {
        name: 'X',
        method: 'percent',
        participants: [
          { person_id: selfId, percent: 60 },
          { person_id: parceira.id, percent: 39.9998 },
        ],
      });

      await expect422(res, 'BUSINESS_RULE', [
        { field: 'participants', issue: 'percent_sum', sum: 99.9998 },
      ]);
    });

    it('income_zero', async () => {
      const { ana, selfId, parceira } = await setup();

      const res = await post(ana, ana.workspaceId, {
        name: 'X',
        method: 'income_proportional',
        participants: [
          { person_id: selfId, income_cents: 0 },
          { person_id: parceira.id, income_cents: 0 },
        ],
      });

      await expect422(res, 'BUSINESS_RULE', [{ field: 'participants', issue: 'income_zero' }]);
    });

    it.each(['equal', 'income_proportional'])('min_participants (%s com 1)', async (method) => {
      const { ana, selfId } = await setup();

      const res = await post(ana, ana.workspaceId, {
        name: 'X',
        method,
        participants: [{ person_id: selfId, income_cents: 1000 }],
      });

      await expect422(res, 'BUSINESS_RULE', [
        { field: 'participants', issue: 'min_participants', min: 2 },
      ]);
    });

    it.each(['equal', 'income_proportional'])('self_required (%s sem "eu")', async (method) => {
      const { ana, parceira, mae } = await setup();

      const res = await post(ana, ana.workspaceId, {
        name: 'X',
        method,
        participants: [
          { person_id: parceira.id, income_cents: 100 },
          { person_id: mae.id, income_cents: 100 },
        ],
      });

      await expect422(res, 'BUSINESS_RULE', [{ field: 'participants', issue: 'self_required' }]);
    });
  });

  it('erros múltiplos (percent_missing + person_archived + percent_sum ausente) voltam juntos', async () => {
    const { ana, ws, selfId } = await setup();
    const antiga = await makePerson(ws, { name: 'Antiga', archived: true });

    const res = await post(ana, ana.workspaceId, {
      name: 'X',
      method: 'percent',
      participants: [{ person_id: selfId }, { person_id: antiga.id, percent: 100 }],
    });

    await expect422(res, 'BUSINESS_RULE', [
      { field: 'participants.1.person_id', issue: 'person_archived' },
      { field: 'participants.0.percent', issue: 'percent_missing' },
    ]);
  });

  it('equal com 1 participante que não é "eu": min_participants e self_required juntos', async () => {
    const { ana, parceira } = await setup();

    const res = await post(ana, ana.workspaceId, {
      name: 'X',
      method: 'equal',
      participants: [{ person_id: parceira.id }],
    });

    await expect422(res, 'BUSINESS_RULE', [
      { field: 'participants', issue: 'min_participants', min: 2 },
      { field: 'participants', issue: 'self_required' },
    ]);
  });

  it.each([
    ['pessoa repetida', { participants: 'dup' }, 'participants'],
    ['sem nome', { name: undefined }, 'name'],
    ['nome com 61 caracteres', { name: 'x'.repeat(61) }, 'name'],
    ['método desconhecido', { method: 'half' }, 'method'],
    ['nenhum participante', { participants: [] }, 'participants'],
    ['11 participantes', { participants: 'eleven' }, 'participants'],
    ['percent acima de 100', { participants: 'pct101' }, 'participants.0.percent'],
    ['percent com 5 casas', { participants: 'pct5' }, 'participants.0.percent'],
    ['income_cents negativo', { participants: 'neg' }, 'participants.0.income_cents'],
    ['income_cents não inteiro', { participants: 'frac' }, 'participants.0.income_cents'],
    ['campo desconhecido', { extra: 1 }, undefined],
  ])('%s → 400 VALIDATION_ERROR', async (_label, change, field) => {
    const { ana, selfId, parceira } = await setup();
    const variants: Record<string, unknown> = {
      dup: [{ person_id: selfId }, { person_id: selfId }],
      eleven: Array.from({ length: 11 }, () => ({ person_id: randomUUID() })),
      pct101: [{ person_id: selfId, percent: 101 }],
      pct5: [{ person_id: selfId, percent: 33.33333 }],
      neg: [{ person_id: selfId, income_cents: -1 }],
      frac: [{ person_id: selfId, income_cents: 1.5 }],
    };
    const body: Record<string, unknown> = {
      name: 'X',
      method: 'equal',
      participants: [{ person_id: selfId }, { person_id: parceira.id }],
      ...change,
    };
    if (typeof body.participants === 'string') body.participants = variants[body.participants];

    const res = await post(ana, ana.workspaceId, body);

    expect(res.statusCode).toBe(400);
    const { error } = res.json<ErrorBody>();
    expect(error.code).toBe('VALIDATION_ERROR');
    if (field) expect(error.details!.map((d) => d.field)).toContain(field);
  });

  it('editor cria; viewer 403; não membro 404 WORKSPACE_NOT_FOUND', async () => {
    const { ana, ws, selfId, parceira } = await setup();
    const body = {
      name: 'Meio a meio',
      method: 'equal',
      participants: [{ person_id: selfId }, { person_id: parceira.id }],
    };
    const editor = await makeUser();
    const viewer = await makeUser();
    const stranger = await makeUser();
    await addMember(ws, editor, 'editor');
    await addMember(ws, viewer, 'viewer');

    expect((await post(editor, ana.workspaceId, body)).statusCode).toBe(201);

    const forbidden = await post(viewer, ana.workspaceId, body);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json<ErrorBody>().error.code).toBe('FORBIDDEN');

    const hidden = await post(stranger, ana.workspaceId, body);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
