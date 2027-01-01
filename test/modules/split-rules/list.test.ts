import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { findRule } from '../../../src/modules/split-rules/repository.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface ParticipantItem {
  person_id: string;
  person_name: string;
  is_self: boolean;
  percent: number | null;
  income_cents: number | null;
  ratio: number;
}

interface SplitRuleItem {
  id: string;
  name: string;
  method: string;
  archived_at: string | null;
  participants: ParticipantItem[];
}

describe('GET {ws}/split-rules (BE-040)', () => {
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
      url: `/v1/workspaces/${workspaceId}/split-rules${query}`,
      headers: await login(user),
    });

  const items = async (user: { id: string }, workspaceId: string, query = '') => {
    const res = await list(user, workspaceId, query);
    expect(res.statusCode).toBe(200);
    return res.json<{ items: SplitRuleItem[] }>().items;
  };

  /** Usuário cadastrado com a pessoa "eu" renomeada, para os testes conferirem nomes. */
  const setup = async (selfName = 'Ana') => {
    const ana = await makeRegisteredUser();
    const { rows } = await asOwner<{ id: string }>(
      `UPDATE people SET name = $2 WHERE workspace_id = $1 AND is_self RETURNING id`,
      [ana.workspaceId, selfName],
    );
    const ws = { id: ana.workspaceId };
    return { ana, ws, selfId: rows[0]!.id };
  };

  const ratioSum = (rule: SplitRuleItem) => rule.participants.reduce((s, p) => s + p.ratio, 0);

  it('regra 60/40 por renda e "100% Mãe": as duas listadas, ratio somando 1 em cada', async () => {
    const { ana, ws, selfId } = await setup();
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const casal = await makeSplitRule(ws, {
      name: 'Casal proporcional à renda',
      method: 'income_proportional',
      participants: [
        { person_id: selfId, income_cents: 900000 },
        { person_id: parceira.id, income_cents: 600000 },
      ],
    });
    const cemMae = await makeSplitRule(ws, {
      name: '100% Mãe',
      method: 'percent',
      participants: [
        { person_id: selfId, percent: 0 },
        { person_id: mae.id, percent: 100 },
      ],
    });

    const rules = await items(ana, ana.workspaceId);

    expect(rules).toEqual([
      {
        id: cemMae.id,
        name: '100% Mãe',
        method: 'percent',
        archived_at: null,
        participants: [
          {
            person_id: selfId,
            person_name: 'Ana',
            is_self: true,
            percent: 0,
            income_cents: null,
            ratio: 0,
          },
          {
            person_id: mae.id,
            person_name: 'Mãe',
            is_self: false,
            percent: 100,
            income_cents: null,
            ratio: 1,
          },
        ],
      },
      {
        id: casal.id,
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
      },
    ]);
    for (const rule of rules) expect(Math.abs(ratioSum(rule) - 1)).toBeLessThan(1e-9);
  });

  it('"eu" aparece primeiro nos participantes; os demais por nome, sem diferenciar maiúsculas', async () => {
    const { ana, ws, selfId } = await setup('Zuleica');
    const bia = await makePerson(ws, { name: 'bia' });
    const beto = await makePerson(ws, { name: 'Beto' });
    const caio = await makePerson(ws, { name: 'Caio' });
    await makeSplitRule(ws, {
      name: 'Todos iguais',
      method: 'equal',
      participants: [caio, bia, { id: selfId }, beto].map((p) => ({ person_id: p.id })),
    });

    const [rule] = await items(ana, ana.workspaceId);

    expect(rule!.participants.map((p) => [p.person_name, p.is_self])).toEqual([
      ['Zuleica', true],
      ['Beto', false],
      ['bia', false],
      ['Caio', false],
    ]);
    expect(rule!.participants.map((p) => p.ratio)).toEqual([0.25, 0.25, 0.25, 0.25]);
  });

  it('arquivada fica fora por padrão; include_archived=true a traz com archived_at', async () => {
    const { ana, ws, selfId } = await setup();
    const mae = await makePerson(ws, { name: 'Mãe' });
    const ativa = await makeSplitRule(ws, {
      name: 'Ativa',
      method: 'percent',
      participants: [
        { person_id: selfId, percent: 50 },
        { person_id: mae.id, percent: 50 },
      ],
    });
    const arquivada = await makeSplitRule(ws, {
      name: 'Arquivada',
      method: 'equal',
      archived: true,
      participants: [{ person_id: selfId }, { person_id: mae.id }],
    });

    expect((await items(ana, ana.workspaceId)).map((r) => r.id)).toEqual([ativa.id]);

    const all = await items(ana, ana.workspaceId, '?include_archived=true');
    expect(all.map((r) => r.id)).toEqual([arquivada.id, ativa.id]);
    expect(all[0]!.archived_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    expect(all[1]!.archived_at).toBeNull();

    expect((await items(ana, ana.workspaceId, '?include_archived=false')).length).toBe(1);
  });

  it('ordena por nome sem diferenciar maiúsculas', async () => {
    const { ana, ws, selfId } = await setup();
    for (const name of ['casal', 'Amigos', 'Bruno', 'aluguel']) {
      await makeSplitRule(ws, { name, method: 'equal', participants: [{ person_id: selfId }] });
    }

    expect((await items(ana, ana.workspaceId)).map((r) => r.name)).toEqual([
      'aluguel',
      'Amigos',
      'Bruno',
      'casal',
    ]);
  });

  it('ratio arredondado a 6 casas; regra sem participantes vem com lista vazia', async () => {
    const { ana, ws, selfId } = await setup();
    const [b, c] = [await makePerson(ws, { name: 'B' }), await makePerson(ws, { name: 'C' })];
    await makeSplitRule(ws, {
      name: 'Terços',
      method: 'equal',
      participants: [{ person_id: selfId }, { person_id: b.id }, { person_id: c.id }],
    });
    await makeSplitRule(ws, { name: 'Vazia', method: 'equal', participants: [] });

    const [tercos, vazia] = await items(ana, ana.workspaceId);

    expect(tercos!.participants.map((p) => p.ratio)).toEqual([0.333333, 0.333333, 0.333333]);
    expect(vazia!.participants).toEqual([]);
  });

  it('percent com casas decimais chega como número', async () => {
    const { ana, ws, selfId } = await setup();
    const b = await makePerson(ws, { name: 'B' });
    await makeSplitRule(ws, {
      name: 'Quebrada',
      method: 'percent',
      participants: [
        { person_id: selfId, percent: 33.3333 },
        { person_id: b.id, percent: 66.6667 },
      ],
    });

    const [rule] = await items(ana, ana.workspaceId);

    expect(rule!.participants.map((p) => [p.percent, p.ratio])).toEqual([
      [33.3333, 0.333333],
      [66.6667, 0.666667],
    ]);
    expect(Math.abs(ratioSum(rule!) - 1)).toBeLessThan(1e-9);
  });

  it('workspace sem regras devolve items vazio', async () => {
    const { ana } = await setup();

    expect(await items(ana, ana.workspaceId)).toEqual([]);
  });

  it('não mostra regras de outro workspace', async () => {
    const { ana, ws, selfId } = await setup();
    await makeSplitRule(ws, {
      name: 'Minha',
      method: 'equal',
      participants: [{ person_id: selfId }],
    });
    const bruno = await makeUser();
    const other = await makeWorkspace(bruno, 'Outro');
    const pessoa = await makePerson(other, { name: 'Pessoa' });
    await makeSplitRule(other, {
      name: 'Do outro',
      method: 'equal',
      participants: [{ person_id: pessoa.id }],
    });

    expect((await items(ana, ana.workspaceId)).map((r) => r.name)).toEqual(['Minha']);
    expect((await items(bruno, other.id)).map((r) => r.name)).toEqual(['Do outro']);
  });

  it('viewer lista; não membro recebe 404 WORKSPACE_NOT_FOUND', async () => {
    const { ana, ws, selfId } = await setup();
    await makeSplitRule(ws, {
      name: 'Casal',
      method: 'equal',
      participants: [{ person_id: selfId }],
    });
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const stranger = await makeUser();

    expect((await items(viewer, ana.workspaceId)).map((r) => r.name)).toEqual(['Casal']);

    const res = await list(stranger, ana.workspaceId);
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('include_archived inválido ou parâmetro desconhecido dá 400 VALIDATION_ERROR', async () => {
    const { ana } = await setup();

    for (const query of ['?include_archived=sim', '?foo=1']) {
      const res = await list(ana, ana.workspaceId, query);
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('findRule devolve a regra do workspace (arquivada também) e undefined fora dele', async () => {
    const { ana, ws, selfId } = await setup();
    const rule = await makeSplitRule(ws, {
      name: 'Arquivada',
      method: 'equal',
      archived: true,
      participants: [{ person_id: selfId }],
    });
    const bruno = await makeUser();
    const other = await makeWorkspace(bruno, 'Outro');

    await asAppUser(ana.id, async (tx) => {
      const found = await findRule(tx, ana.workspaceId, rule.id);
      expect(found).toMatchObject({ id: rule.id, name: 'Arquivada', method: 'equal' });
      expect(found!.archived_at).toBeInstanceOf(Date);
      expect(found!.participants).toEqual([
        {
          person_id: selfId,
          person_name: 'Ana',
          is_self: true,
          percent: null,
          income_cents: null,
          ratio: 1,
        },
      ]);
      expect(await findRule(tx, other.id, rule.id)).toBeUndefined();
    });
  });
});
