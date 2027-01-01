import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeAccount, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface AccountItem {
  id: string;
  name: string;
  kind: string;
  institution: string | null;
  closing_day: number | null;
  due_day: number | null;
  credit_limit_cents: number | null;
  color: string | null;
  sort_order: number;
  archived_at: string | null;
}

describe('GET {ws}/accounts (BE-030)', () => {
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
      url: `/v1/workspaces/${workspaceId}/accounts${query}`,
      headers: await login(user),
    });

  const items = async (user: { id: string }, workspaceId: string, query = '') => {
    const res = await list(user, workspaceId, query);
    expect(res.statusCode).toBe(200);
    return res.json<{ items: AccountItem[] }>().items;
  };

  const names = (accounts: AccountItem[]) => accounts.map((a) => a.name);

  it('workspace novo: lista vazia', async () => {
    const ana = await makeRegisteredUser();

    expect(await items(ana, ana.workspaceId)).toEqual([]);
  });

  it('devolve todos os campos da conta', async () => {
    const ana = await makeRegisteredUser();
    const inter = await makeAccount(
      { id: ana.workspaceId },
      {
        name: 'Inter',
        kind: 'credit_card',
        institution: 'Banco Inter',
        closing_day: 3,
        due_day: 10,
        credit_limit_cents: 800000,
        color: '#FF7A00',
        sort_order: 1,
      },
    );
    const corrente = await makeAccount(
      { id: ana.workspaceId },
      { name: 'Conta corrente', kind: 'checking', sort_order: 2 },
    );

    expect(await items(ana, ana.workspaceId)).toEqual([
      {
        id: inter.id,
        name: 'Inter',
        kind: 'credit_card',
        institution: 'Banco Inter',
        closing_day: 3,
        due_day: 10,
        credit_limit_cents: 800000,
        color: '#FF7A00',
        sort_order: 1,
        archived_at: null,
      },
      {
        id: corrente.id,
        name: 'Conta corrente',
        kind: 'checking',
        institution: null,
        closing_day: null,
        due_day: null,
        credit_limit_cents: null,
        color: null,
        sort_order: 2,
        archived_at: null,
      },
    ]);
  });

  it('ordena por sort_order e depois por nome, sem diferenciar maiúsculas', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeAccount(ws, { name: 'Zeta', sort_order: 1 });
    await makeAccount(ws, { name: 'nubank', sort_order: 2 });
    await makeAccount(ws, { name: 'Amazon', sort_order: 2 });
    await makeAccount(ws, { name: 'Itaú', sort_order: 2 });
    await makeAccount(ws, { name: 'Caixa', sort_order: 0 });

    expect(names(await items(ana, ana.workspaceId))).toEqual([
      'Caixa',
      'Zeta',
      'Amazon',
      'Itaú',
      'nubank',
    ]);
  });

  it('kind=credit_card&kind=loan traz só esses dois tipos', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeAccount(ws, { name: 'Inter', kind: 'credit_card', sort_order: 1 });
    await makeAccount(ws, { name: 'Conta corrente', kind: 'checking', sort_order: 2 });
    await makeAccount(ws, { name: 'Carteira', kind: 'cash', sort_order: 3 });
    await makeAccount(ws, { name: 'Nu empréstimo', kind: 'loan', sort_order: 4 });
    await makeAccount(ws, { name: 'Vale', kind: 'other', sort_order: 5 });

    const varios = await items(ana, ana.workspaceId, '?kind=credit_card&kind=loan');
    const um = await items(ana, ana.workspaceId, '?kind=loan');

    expect(varios.map((a) => [a.name, a.kind])).toEqual([
      ['Inter', 'credit_card'],
      ['Nu empréstimo', 'loan'],
    ]);
    expect(names(um)).toEqual(['Nu empréstimo']);
  });

  it('kind=xpto: 400 VALIDATION_ERROR apontando kind', async () => {
    const ana = await makeRegisteredUser();

    for (const query of ['?kind=xpto', '?kind=loan&kind=xpto']) {
      const res = await list(ana, ana.workspaceId, query);

      expect(res.statusCode).toBe(400);
      const { error } = res.json<{ error: { code: string; details: { field: string }[] } }>();
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.details.map((d) => d.field).join(',')).toContain('kind');
    }
  });

  it('arquivadas ficam fora por padrão e entram com include_archived=true', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeAccount(ws, { name: 'Inter', sort_order: 1 });
    const antiga = await makeAccount(ws, { name: 'PicPay', sort_order: 2, archived: true });

    const padrao = await items(ana, ana.workspaceId);
    const falso = await items(ana, ana.workspaceId, '?include_archived=false');
    const todas = await items(ana, ana.workspaceId, '?include_archived=true');

    expect(names(padrao)).toEqual(['Inter']);
    expect(names(falso)).toEqual(['Inter']);
    expect(names(todas)).toEqual(['Inter', 'PicPay']);
    const { rows } = await asOwner<{ archived_at: Date }>(
      'SELECT archived_at FROM accounts WHERE id = $1',
      [antiga.id],
    );
    expect(todas[1]!.archived_at).toBe(rows[0]!.archived_at.toISOString());
  });

  it('filtro por kind combinado com include_archived', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeAccount(ws, { name: 'Inter', kind: 'credit_card', sort_order: 1 });
    await makeAccount(ws, { name: 'PicPay', kind: 'credit_card', sort_order: 2, archived: true });
    await makeAccount(ws, { name: 'Mãe', kind: 'loan', sort_order: 3, archived: true });

    expect(names(await items(ana, ana.workspaceId, '?kind=credit_card'))).toEqual(['Inter']);
    expect(
      names(await items(ana, ana.workspaceId, '?kind=credit_card&include_archived=true')),
    ).toEqual(['Inter', 'PicPay']);
  });

  it('include_archived=talvez e parâmetro desconhecido: 400 VALIDATION_ERROR', async () => {
    const ana = await makeRegisteredUser();

    for (const query of ['?include_archived=talvez', '?foo=1']) {
      const res = await list(ana, ana.workspaceId, query);

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('não lista contas de outro workspace', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await makeAccount({ id: bia.workspaceId }, { name: 'Nubank da Bia' });

    expect(await items(ana, ana.workspaceId)).toEqual([]);
  });

  it('viewer consegue listar', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'viewer');
    await makeAccount({ id: ana.workspaceId }, { name: 'Inter' });

    expect(names(await items(bia, ana.workspaceId))).toEqual(['Inter']);
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();

    const res = await list(bia, ana.workspaceId);

    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('sem token: 401 UNAUTHENTICATED', async () => {
    const ana = await makeRegisteredUser();

    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/accounts`,
    });

    expect(res.statusCode).toBe(401);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
  });
});
