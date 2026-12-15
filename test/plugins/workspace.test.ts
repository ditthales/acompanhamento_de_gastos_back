import { randomUUID } from 'node:crypto';
import type { FastifyRequest, LightMyRequestResponse } from 'fastify';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { WsParams } from '../../src/lib/schemas.js';
import { withWorkspace } from '../../src/plugins/workspace.js';
import { buildTestApp, login } from '../helpers/app.js';
import { asOwner, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeUser,
  makeWorkspace,
  type TestUser,
  type TestWorkspace,
} from '../helpers/factories.js';

const URL = '/v1/workspaces/:workspaceId/__test';

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

function code(res: LightMyRequestResponse) {
  return res.json<{ error?: { code: string } }>().error?.code;
}

describe('middleware de workspace e papel (BE-007)', () => {
  let app: App;
  let owner: TestUser;
  let editor: TestUser;
  let viewer: TestUser;
  let outsider: TestUser;
  let ws: TestWorkspace;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();

    const handler = (req: FastifyRequest) =>
      withWorkspace(req, async ({ tx, ws, userId }) => {
        const { rows } = await tx.query<{ uid: string }>(
          `SELECT current_setting('app.user_id') AS uid`,
        );
        return { ws, userId, txUser: rows[0]?.uid, reqWorkspace: req.workspace };
      });
    const schema = { params: WsParams };
    app.get(URL, { config: { minRole: 'viewer' }, schema }, handler);
    app.post(URL, { config: { minRole: 'editor' }, schema }, handler);
    app.delete(URL, { config: { minRole: 'editor' }, schema }, handler);
    app.patch(URL, { config: { minRole: 'owner' }, schema }, handler);
    app.post(`${URL}/body`, {
      config: { minRole: 'editor' },
      schema: { params: WsParams, body: z.strictObject({ name: z.string() }) },
      handler: (req) => withWorkspace(req, () => ({ name: req.body.name })),
    });

    owner = await makeUser();
    editor = await makeUser();
    viewer = await makeUser();
    outsider = await makeUser();
    ws = await makeWorkspace(owner);
    await addMember(ws, editor, 'editor');
    await addMember(ws, viewer, 'viewer');
    // O de fora é dono de outro workspace: ser membro de algum não basta.
    await makeWorkspace(outsider, 'Outro');
  });

  afterEach(async () => {
    await app.close();
  });

  const call = async (method: Method, user: TestUser, workspaceId = ws.id, suffix = '') =>
    app.inject({
      method,
      url: `/v1/workspaces/${workspaceId}/__test${suffix}`,
      headers: await login(user),
    });

  describe('matriz papel × método', () => {
    const matrix: [string, () => TestUser, Record<Exclude<Method, 'DELETE'>, number>][] = [
      ['owner', () => owner, { GET: 200, POST: 200, PATCH: 200 }],
      ['editor', () => editor, { GET: 200, POST: 200, PATCH: 403 }],
      ['viewer', () => viewer, { GET: 200, POST: 403, PATCH: 403 }],
      ['não membro', () => outsider, { GET: 404, POST: 404, PATCH: 404 }],
    ];

    for (const [name, user, expected] of matrix) {
      for (const [method, status] of Object.entries(expected) as [Method, number][]) {
        it(`${name} × ${method} (min ${method === 'GET' ? 'viewer' : method === 'POST' ? 'editor' : 'owner'}) → ${status}`, async () => {
          const res = await call(method, user());
          expect(res.statusCode).toBe(status);
          if (status === 403) expect(code(res)).toBe('FORBIDDEN');
          if (status === 404) expect(code(res)).toBe('WORKSPACE_NOT_FOUND');
        });
      }
    }
  });

  it('viewer recebe 403 em POST, PATCH e DELETE', async () => {
    for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
      const res = await call(method, viewer);
      expect(res.statusCode).toBe(403);
      expect(code(res)).toBe('FORBIDDEN');
    }
  });

  it('não membro recebe 404 WORKSPACE_NOT_FOUND em todo método', async () => {
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE'] as const) {
      const res = await call(method, outsider);
      expect(res.statusCode).toBe(404);
      expect(code(res)).toBe('WORKSPACE_NOT_FOUND');
    }
  });

  it('workspace inexistente → mesma resposta do não membro', async () => {
    const missing = await call('GET', owner, randomUUID());
    const notMember = await call('GET', outsider);
    expect(missing.statusCode).toBe(404);
    expect(code(missing)).toBe('WORKSPACE_NOT_FOUND');
    const strip = (r: LightMyRequestResponse) => ({
      ...r.json<{ error: object }>().error,
      request_id: undefined,
    });
    expect(strip(missing)).toEqual(strip(notMember));
  });

  it("workspaceId = 'abc' → 400 VALIDATION_ERROR no campo workspaceId", async () => {
    const res = await call('GET', owner, 'abc');
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: { code: string; details: { field?: string }[] } }>();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details).toEqual([expect.objectContaining({ field: 'workspaceId' })]);
  });

  it('sem token → 401 antes de olhar o workspace', async () => {
    const res = await app.inject({ method: 'GET', url: `/v1/workspaces/${ws.id}/__test` });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('UNAUTHENTICATED');
  });

  it('usuário excluído → 401 UNAUTHENTICATED', async () => {
    const headers = await login(editor);
    await asOwner(`UPDATE users SET deleted_at = now() WHERE id = $1`, [editor.id]);
    const res = await app.inject({ method: 'GET', url: `/v1/workspaces/${ws.id}/__test`, headers });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('UNAUTHENTICATED');
  });

  it('o handler recebe ws, userId, request.workspace e a transação do usuário', async () => {
    const res = await call('GET', editor);
    expect(res.statusCode).toBe(200);
    const expected = { id: ws.id, role: 'editor' };
    expect(res.json()).toEqual({
      ws: expected,
      userId: editor.id,
      txUser: editor.id,
      reqWorkspace: expected,
    });
  });

  it('o corpo validado chega tipado ao handler', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws.id}/__test/body`,
      headers: await login(editor),
      payload: { name: 'Mercado' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Mercado' });
  });

  describe('registro de rotas sob {ws}', () => {
    const handler = (req: FastifyRequest) => withWorkspace(req, () => ({ ok: true }));

    it('sem minRole → erro no registro', () => {
      expect(() =>
        app.get('/v1/workspaces/:workspaceId/sem-papel', { schema: { params: WsParams } }, handler),
      ).toThrow(/minRole/);
    });

    it('minRole inválido → erro no registro', () => {
      expect(() =>
        app.get(
          '/v1/workspaces/:workspaceId/papel-errado',
          {
            config: { minRole: 'admin' as 'owner' },
            schema: { params: WsParams },
          },
          handler,
        ),
      ).toThrow(/minRole/);
    });

    it('sem schema de params → erro no registro', () => {
      expect(() =>
        app.get(
          '/v1/workspaces/:workspaceId/sem-params',
          { config: { minRole: 'viewer' } },
          handler,
        ),
      ).toThrow(/schema\.params/);
    });

    it('pública → erro no registro', () => {
      expect(() =>
        app.get(
          '/v1/workspaces/:workspaceId/publica',
          { config: { public: true, minRole: 'viewer' }, schema: { params: WsParams } },
          handler,
        ),
      ).toThrow(/pública/);
    });

    it('rota sob {ws} que responde sem withWorkspace → 500', async () => {
      app.get(
        '/v1/workspaces/:workspaceId/esquecida',
        { config: { minRole: 'viewer' }, schema: { params: WsParams } },
        () => ({ ok: true }),
      );
      const res = await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${ws.id}/esquecida`,
        headers: await login(owner),
      });
      expect(res.statusCode).toBe(500);
      expect(code(res)).toBe('INTERNAL');
    });

    it('as rotas válidas entram em app.workspaceRoutes', () => {
      const keys = app.workspaceRoutes.map((r) => `${r.method} ${r.url} ${r.minRole}`);
      expect(keys).toEqual(
        expect.arrayContaining([
          `GET ${URL} viewer`,
          `POST ${URL} editor`,
          `DELETE ${URL} editor`,
          `PATCH ${URL} owner`,
        ]),
      );
    });
  });
});
