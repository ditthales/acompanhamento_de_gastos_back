import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makePerson,
  makeRegisteredUser,
  makeUser,
  makeWorkspace,
  TEST_PASSWORD,
  type TestRole,
} from '../../helpers/factories.js';
import { agentToken, mcpUrl } from '../../helpers/mcp.js';

interface Workspace {
  id: string;
  name: string;
  role: string;
  archived_at: string | null;
}
interface ErrorBody {
  error: { code: string; details?: Record<string, unknown>[] };
}
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

describe('criar, arquivar e restaurar espaços (BE-180)', () => {
  let app: App;
  let ana: Awaited<ReturnType<typeof makeRegisteredUser>>;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    ana = await makeRegisteredUser();
  });
  afterEach(async () => {
    await app.close();
  });

  const call = async (user: { id: string }, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, headers: await login(user), ...(payload && { payload }) });
  const create = (user: { id: string }, payload: object = { name: 'Casa' }) =>
    call(user, 'POST', '/v1/workspaces', payload);
  const archive = (user: { id: string }, id: string) =>
    call(user, 'DELETE', `/v1/workspaces/${id}`);
  const patch = (user: { id: string }, id: string, payload: object) =>
    call(user, 'PATCH', `/v1/workspaces/${id}`, payload);
  const list = async (user: { id: string }, query = '') =>
    (await call(user, 'GET', `/v1/workspaces${query}`)).json<{ items: Workspace[] }>().items;
  const defaultOf = async (user: { id: string }) =>
    (await call(user, 'GET', '/v1/me')).json<{ default_workspace_id: string | null }>()
      .default_workspace_id;
  const codeOf = (res: { json: () => unknown }) => (res.json() as ErrorBody).error.code;

  describe('criar', () => {
    it('201 com Location, a pessoa "eu" e as mesmas categorias do cadastro', async () => {
      const id = randomUUID();
      const res = await create(ana, { id, name: '  Casa ' });

      expect(res.statusCode, res.body).toBe(201);
      expect(res.headers.location).toBe(`/v1/workspaces/${id}`);
      expect(res.json()).toMatchObject({
        id,
        name: 'Casa',
        role: 'owner',
        archived_at: null,
        accounts_count: 0,
        people_count: 0,
        cycles_count: 0,
      });
      const { rows: people } = await asOwner(
        'SELECT name, is_self FROM people WHERE workspace_id = $1',
        [id],
      );
      expect(people).toEqual([{ name: 'Usuário de teste', is_self: true }]);
      const categories = async (ws: string) =>
        (
          await asOwner(
            `SELECT code, name, scope, color, sort_order FROM categories
              WHERE workspace_id = $1 ORDER BY sort_order`,
            [ws],
          )
        ).rows;
      expect(await categories(id)).toEqual(await categories(ana.workspaceId));
      expect(await categories(id)).toHaveLength(14);
      expect((await list(ana)).map((w) => w.name)).toEqual(['Minhas finanças', 'Casa']);
    });

    it('id repetido: 409; nome vazio ou campo desconhecido: 400', async () => {
      expect(codeOf(await create(ana, { id: ana.workspaceId, name: 'Casa' }))).toBe('DUPLICATE_ID');
      expect((await create(ana, { name: ' ' })).statusCode).toBe(400);
      expect((await create(ana, { name: 'Casa', currency: 'USD' })).statusCode).toBe(400);
    });

    it('no máximo 10 ativos de que é owner, mesmo em pedidos simultâneos', async () => {
      // Participar do espaço de outra pessoa não conta.
      const bia = await makeUser();
      await addMember(await makeWorkspace(bia), ana, 'editor');
      for (let i = 0; i < 8; i++) expect((await create(ana)).statusCode).toBe(201);

      const both = await Promise.all([create(ana), create(ana)]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([201, 422]);
      expect(both.find((r) => r.statusCode === 422)!.json<ErrorBody>().error.details).toEqual([
        { issue: 'too_many_workspaces', limit: 10 },
      ]);

      const [first] = await list(ana);
      expect((await archive(ana, first!.id)).statusCode).toBe(204);
      expect((await create(ana)).statusCode).toBe(201);
      expect((await patch(ana, first!.id, { archived: false })).statusCode).toBe(422);
    });

    it('os dados de um espaço não aparecem no outro', async () => {
      const casa = (await create(ana)).json<Workspace>();
      const account = await makeAccount({ id: ana.workspaceId }, { name: 'Nubank' });

      const accounts = await call(ana, 'GET', `/v1/workspaces/${casa.id}/accounts`);
      expect(accounts.json()).toEqual({ items: [] });
      const other = await call(ana, 'GET', `/v1/workspaces/${casa.id}/accounts/${account.id}`);
      expect(other.statusCode).toBe(404);
    });
  });

  describe('arquivar e restaurar', () => {
    let casa: string;
    beforeEach(async () => {
      casa = (await create(ana)).json<Workspace>().id;
    });

    it('some da lista, continua legível, e volta como era', async () => {
      expect((await archive(ana, casa)).statusCode).toBe(204);

      expect((await list(ana)).map((w) => w.id)).toEqual([ana.workspaceId]);
      const all = await list(ana, '?include_archived=true');
      expect(all.map((w) => [w.id, w.archived_at !== null])).toEqual([
        [ana.workspaceId, false],
        [casa, true],
      ]);
      const read = await call(ana, 'GET', `/v1/workspaces/${casa}`);
      expect(read.json<Workspace>().archived_at).toBe(all[1]!.archived_at);
      expect((await call(ana, 'GET', `/v1/workspaces/${casa}/categories`)).statusCode).toBe(200);

      // De novo: nada muda.
      expect((await archive(ana, casa)).statusCode).toBe(204);
      expect(await list(ana, '?include_archived=true')).toEqual(all);

      const back = await patch(ana, casa, { archived: false });
      expect(back.json()).toMatchObject({ id: casa, name: 'Casa', archived_at: null });
      expect((await list(ana)).map((w) => w.id)).toEqual([ana.workspaceId, casa]);
    });

    it('renomear um arquivado: 409, a menos que restaure junto', async () => {
      await archive(ana, casa);
      expect(codeOf(await patch(ana, casa, { name: 'Lar' }))).toBe('WORKSPACE_ARCHIVED');
      const res = await patch(ana, casa, { name: 'Lar', archived: false });
      expect(res.json()).toMatchObject({ name: 'Lar', archived_at: null });
      expect((await patch(ana, casa, { archived: true })).statusCode).toBe(400);
    });

    it('o único ativo não pode ser arquivado, nem os dois ao mesmo tempo', async () => {
      const both = await Promise.all([archive(ana, casa), archive(ana, ana.workspaceId)]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([204, 409]);
      expect(codeOf(both.find((r) => r.statusCode === 409)!)).toBe('LAST_WORKSPACE');
      expect(await list(ana)).toHaveLength(1);
    });

    it.each<TestRole>(['editor', 'viewer'])('%s não arquiva nem restaura: 403', async (role) => {
      const bia = await makeUser();
      await addMember({ id: casa }, bia, role);
      expect((await archive(bia, casa)).statusCode).toBe(403);
      await archive(ana, casa);
      expect((await patch(bia, casa, { archived: false })).statusCode).toBe(403);
      expect((await archive(await makeUser(), casa)).statusCode).toBe(404);
    });

    it('revoga os agentes, e o de antes não volta com o espaço', async () => {
      const { token } = await agentToken(app, ana, casa);
      const other = await agentToken(app, ana, ana.workspaceId);
      const ping = async (workspaceId: string, bearer: string) =>
        (
          await app.inject({
            method: 'POST',
            url: mcpUrl(workspaceId),
            headers: {
              authorization: `Bearer ${bearer}`,
              accept: 'application/json, text/event-stream',
            },
            payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
          })
        ).statusCode;
      expect(await ping(casa, token)).toBe(200);

      await archive(ana, casa);
      expect(await ping(casa, token)).toBe(401);
      expect(await ping(ana.workspaceId, other.token)).toBe(200);
      await patch(ana, casa, { archived: false });
      expect(await ping(casa, token)).toBe(401);
    });

    it('toda escrita no arquivado: 409 WORKSPACE_ARCHIVED', async () => {
      const ws = { id: casa };
      const id = randomUUID();
      const person = await makePerson(ws);
      const account = await makeAccount(ws);
      const category = await makeCategory(ws);
      await archive(ana, casa);

      const writes: [Method, string, object?][] = [
        ['POST', 'people', { name: 'Bia' }],
        ['PATCH', `people/${person.id}`, { name: 'Bia' }],
        ['DELETE', `people/${person.id}`],
        ['POST', 'accounts', { name: 'Itaú', kind: 'checking' }],
        ['DELETE', `accounts/${account.id}`],
        ['POST', 'categories', { name: 'Pets', scope: 'expense' }],
        ['PUT', `budgets/${category.id}`, { amount_cents: 100 }],
        ['POST', 'cycles', { reference_month: '2027-01-01' }],
        ['POST', `cycles/${id}/open`],
        ['DELETE', `transactions/${id}`],
        ['POST', `installment-plans/${id}/cancel`],
        ['DELETE', `recurring-templates/${id}`],
        ['DELETE', `settlements/${id}`],
        ['DELETE', `goals/${id}`],
        ['PUT', `prepaid-cards/${id}/balance`, { balance_cents: 0 }],
        ['POST', 'agent-grants', { name: 'Agente' }],
      ];
      for (const [method, path, payload] of writes) {
        const res = await call(ana, method, `/v1/workspaces/${casa}/${path}`, payload);
        expect([path, res.statusCode, res.body]).toEqual([
          path,
          409,
          expect.stringContaining('WORKSPACE_ARCHIVED'),
        ]);
      }
    });

    it('só estas escritas valem num espaço arquivado', () => {
      expect(
        app.workspaceRoutes.filter((r) => r.allowArchived).map((r) => `${r.method} ${r.url}`),
      ).toEqual([
        'PATCH /v1/workspaces/:workspaceId',
        'DELETE /v1/workspaces/:workspaceId',
        'DELETE /v1/workspaces/:workspaceId/members/:userId',
      ]);
    });
  });

  describe('espaço padrão', () => {
    const choose = (id: string | null) =>
      call(ana, 'PATCH', '/v1/me', { default_workspace_id: id });

    it('vale em GET /v1/me e no login, e null volta ao mais antigo', async () => {
      const casa = (await create(ana)).json<Workspace>().id;
      expect(await defaultOf(ana)).toBe(ana.workspaceId);

      expect((await choose(casa)).statusCode).toBe(200);
      expect(await defaultOf(ana)).toBe(casa);
      const session = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email: ana.email, password: TEST_PASSWORD },
      });
      expect(session.json()).toMatchObject({ default_workspace_id: casa });

      expect((await choose(null)).statusCode).toBe(200);
      expect(await defaultOf(ana)).toBe(ana.workspaceId);
    });

    it('arquivado ou de que ela saiu: vale o mais antigo', async () => {
      const casa = (await create(ana)).json<Workspace>().id;
      await choose(casa);
      await archive(ana, casa);
      expect(await defaultOf(ana)).toBe(ana.workspaceId);

      const bia = await makeUser();
      const shared = await makeWorkspace(bia);
      await addMember(shared, ana, 'viewer');
      await choose(shared.id);
      expect(await defaultOf(ana)).toBe(shared.id);
      await asOwner('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [
        shared.id,
        ana.id,
      ]);
      expect(await defaultOf(ana)).toBe(ana.workspaceId);
    });

    it('inexistente, de outra pessoa ou arquivado: 422, e o resto do pedido não vale', async () => {
      const casa = (await create(ana)).json<Workspace>().id;
      await archive(ana, casa);
      const others = await makeWorkspace(await makeUser());
      for (const id of [randomUUID(), others.id, casa]) {
        const res = await call(ana, 'PATCH', '/v1/me', {
          display_name: 'Ana',
          default_workspace_id: id,
        });
        expect(res.statusCode).toBe(422);
        expect(res.json<ErrorBody>().error).toMatchObject({
          code: 'INVALID_REFERENCE',
          details: [{ field: 'default_workspace_id', issue: 'not_found' }],
        });
      }
      expect(await defaultOf(ana)).toBe(ana.workspaceId);
      expect((await call(ana, 'GET', '/v1/me')).json()).toMatchObject({
        display_name: 'Usuário de teste',
      });
    });
  });

  it('trocar o nome não renomeia o "eu" de um espaço que outra pessoa criou', async () => {
    const bia = await makeRegisteredUser();
    await addMember({ id: bia.workspaceId }, ana, 'owner');
    await call(ana, 'PATCH', '/v1/me', { display_name: 'Ana Souza' });
    const { rows } = await asOwner<{ name: string }>(
      'SELECT name FROM people WHERE workspace_id = $1 AND is_self',
      [bia.workspaceId],
    );
    expect(rows).toEqual([{ name: 'Usuário de teste' }]);
  });
});
