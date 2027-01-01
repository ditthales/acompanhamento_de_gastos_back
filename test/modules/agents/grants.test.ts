import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../../src/app.js';
import type { MemoryMailer } from '../../../src/lib/mailer/memory.js';
import { verifyAgentToken } from '../../../src/modules/agents/service.js';
import { login, testConfig } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeUser, makeWorkspace } from '../../helpers/factories.js';

interface Grant {
  id: string;
  kind: string;
  name: string;
  scopes: string[];
  user_id: string;
  user_name: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
}
type Created = Grant & { token: string };

const DAY = 24 * 60 * 60 * 1000;

describe('{ws}/agent-grants (BE-162)', () => {
  let app: App;
  let raw: string;
  let owner: { id: string; email: string };
  let ws: { id: string };

  beforeEach(async () => {
    await resetDb();
    raw = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        raw += chunk.toString();
        cb();
      },
    });
    app = await buildApp(testConfig({ LOG_LEVEL: 'trace' }), { logStream });
    await app.ready();
    owner = await makeUser({ display_name: 'Ana' });
    ws = await makeWorkspace(owner, 'Casa');
  });

  afterEach(async () => {
    await app.close();
  });

  const call = async (
    user: { id: string },
    method: 'GET' | 'POST' | 'DELETE',
    path = '',
    payload?: object,
    workspaceId = ws.id,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${workspaceId}/agent-grants${path}`,
      headers: await login(user),
      ...(payload ? { payload } : {}),
    });

  const create = async (user: { id: string }, name = 'Claude da Ana', workspaceId = ws.id) => {
    const res = await call(user, 'POST', '', { name }, workspaceId);
    expect(res.statusCode, res.body).toBe(201);
    return res.json<Created>();
  };
  const list = async (user: { id: string }) => {
    const res = await call(user, 'GET');
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ items: Grant[] }>().items;
  };
  const issue = (res: { json: () => unknown }) =>
    (res.json() as { error: { details: { issue: string }[] } }).error.details[0]!.issue;

  it('cria, lista sem o token e revoga', async () => {
    const res = await call(owner, 'POST', '', { name: ' Claude da Ana ' });
    expect(res.statusCode, res.body).toBe(201);
    const { token, ...grant } = res.json<Created>();
    expect(token).toMatch(/^agt_[A-Za-z0-9_-]{43}$/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers.location).toBe(`/v1/workspaces/${ws.id}/agent-grants/${grant.id}`);
    expect(grant).toMatchObject({
      kind: 'token',
      name: 'Claude da Ana',
      scopes: ['finance:read'],
      user_id: owner.id,
      user_name: 'Ana',
      last_used_at: null,
    });
    expect(Date.parse(grant.expires_at) - Date.parse(grant.created_at)).toBe(90 * DAY);

    expect(await list(owner)).toEqual([grant]);
    expect(await verifyAgentToken(token, ws.id)).toMatchObject({
      id: grant.id,
      user_id: owner.id,
      scopes: ['finance:read'],
    });

    expect((await call(owner, 'DELETE', `/${grant.id}`)).statusCode).toBe(204);
    expect(await verifyAgentToken(token, ws.id)).toBeUndefined();
    expect(await list(owner)).toEqual([]);
    expect((await call(owner, 'DELETE', `/${grant.id}`)).statusCode).toBe(404);
  });

  it('valida nome, prazo e escopo', async () => {
    for (const body of [
      {},
      { name: '  ' },
      { name: 'x'.repeat(61) },
      { name: 'x', expires_in_days: 0 },
      { name: 'x', expires_in_days: 366 },
      { name: 'x', expires_in_days: 1.5 },
      { name: 'x', scopes: ['finance:write'] },
      { name: 'x', scopes: [] },
      { name: 'x', token: 'agt_meu' },
    ]) {
      expect((await call(owner, 'POST', '', body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const id = randomUUID();
    const body = { id, name: 'x', expires_in_days: 365, scopes: ['finance:read'] };
    expect((await call(owner, 'POST', '', body)).json<Grant>().id).toBe(id);
    expect((await call(owner, 'POST', '', body)).statusCode).toBe(409);
  });

  it('viewer não cria nem lista; quem não é do espaço recebe 404', async () => {
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    expect((await call(viewer, 'POST', '', { name: 'x' })).statusCode).toBe(403);
    expect((await call(viewer, 'GET')).statusCode).toBe(403);
    expect((await call(await makeUser(), 'GET')).statusCode).toBe(404);
  });

  it('editor só vê e revoga os seus; o dono, os de todos', async () => {
    const editor = await makeUser({ display_name: 'Bia' });
    await addMember(ws, editor, 'editor');
    const owners = await create(owner, 'da Ana');
    const editors = await create(editor, 'da Bia');

    expect((await list(editor)).map((g) => g.name)).toEqual(['da Bia']);
    expect((await list(owner)).map((g) => [g.name, g.user_name])).toEqual([
      ['da Bia', 'Bia'],
      ['da Ana', 'Ana'],
    ]);
    expect((await call(editor, 'DELETE', `/${owners.id}`)).statusCode).toBe(404);
    expect(await verifyAgentToken(owners.token, ws.id)).toBeDefined();
    expect((await call(owner, 'DELETE', `/${editors.id}`)).statusCode).toBe(204);
    expect(await verifyAgentToken(editors.token, ws.id)).toBeUndefined();
  });

  it('no máximo 10 ativos por pessoa no espaço, mesmo ao mesmo tempo', async () => {
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => call(owner, 'POST', '', { name: 'x' })),
    );
    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(10);
    const refused = responses.find((r) => r.statusCode === 422)!;
    expect(issue(refused)).toBe('too_many_agent_grants');

    // Outro espaço e outra pessoa têm o próprio limite.
    await create(owner, 'x', (await makeWorkspace(owner, 'Outro')).id);
    const editor = await makeUser();
    await addMember(ws, editor, 'editor');
    await create(editor);

    // Revogar ou vencer abre vaga.
    const [first, second] = responses
      .filter((r) => r.statusCode === 201)
      .map((r) => r.json<Created>());
    await call(owner, 'DELETE', `/${first!.id}`);
    await create(owner);
    await asOwner(`UPDATE agent_grants SET expires_at = now() WHERE id = $1`, [second!.id]);
    await create(owner);
    expect((await call(owner, 'POST', '', { name: 'x' })).statusCode).toBe(422);
  });

  it('vencido para de valer, mas continua na lista', async () => {
    const { id, token } = await create(owner);
    await asOwner(`UPDATE agent_grants SET expires_at = now() WHERE id = $1`, [id]);
    expect(await verifyAgentToken(token, ws.id)).toBeUndefined();
    expect((await list(owner)).map((g) => g.id)).toEqual([id]);
  });

  it('o token de um espaço não serve em outro', async () => {
    const other = await makeWorkspace(owner, 'Outro');
    const { token } = await create(owner);
    expect(await verifyAgentToken(token, other.id)).toBeUndefined();
    expect(await verifyAgentToken(`${token}x`, ws.id)).toBeUndefined();
    expect(await verifyAgentToken(token.slice(4), ws.id)).toBeUndefined();
  });

  it('remover o membro ou excluir a conta invalida o token', async () => {
    const editor = await makeUser();
    await addMember(ws, editor, 'editor');
    const editors = await create(editor);
    await asOwner(`DELETE FROM workspace_members WHERE user_id = $1`, [editor.id]);
    expect(await verifyAgentToken(editors.token, ws.id)).toBeUndefined();
    // Voltar ao espaço não traz o token de volta.
    await addMember(ws, editor, 'editor');
    expect(await verifyAgentToken(editors.token, ws.id)).toBeUndefined();

    const owners = await create(owner);
    await asOwner(`UPDATE users SET deleted_at = now() WHERE id = $1`, [owner.id]);
    expect(await verifyAgentToken(owners.token, ws.id)).toBeUndefined();
  });

  it('avisa por e-mail, e o token só existe na resposta', async () => {
    const { token } = await create(owner);
    await app.outbox.flush();
    const mails = (app.mailer as MemoryMailer).sent;
    expect(mails).toHaveLength(1);
    expect(mails[0]!.to).toBe(owner.email);
    expect(mails[0]!.text).toContain('"Claude da Ana" agora pode ler os dados do espaço "Casa"');
    expect(mails[0]!.text).toContain('http://localhost:5173/configuracoes/agentes');

    app.log.info({ grant: { token } }, 'alguém logou o objeto');
    expect(raw).toContain('request completed');
    const secret = token.slice(4);
    expect(raw).not.toContain(secret);
    expect(JSON.stringify(mails)).not.toContain(secret);
    const { rows } = await asOwner<{ row: string }>(
      `SELECT row_to_json(g)::text AS row FROM agent_grants g`,
    );
    expect(rows[0]!.row).not.toContain(secret);
  });
});
