import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp, type App } from '../../../src/app.js';
import { defineTool, runTool, type ToolSession } from '../../../src/modules/mcp/tool.js';
import { TOOLS } from '../../../src/modules/mcp/tools/index.js';
import type { WsCtx } from '../../../src/plugins/workspace.js';
import { login, testConfig } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeCycle, makeUser, makeWorkspace } from '../../helpers/factories.js';
import { agentToken, connectAgent, mcpUrl } from '../../helpers/mcp.js';

const CALL = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'listar_ciclos', arguments: {} },
};
const ACCEPT = 'application/json, text/event-stream';

describe('/mcp/workspaces/{id} (BE-163)', () => {
  let app: App;
  let raw: string;
  let owner: { id: string };
  let ws: { id: string };
  let grant: { id: string; token: string };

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
    owner = await makeUser();
    ws = await makeWorkspace(owner, 'Casa');
    grant = await agentToken(app, owner, ws.id);
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (
    headers: Record<string, string> = {},
    payload: object = CALL,
    workspaceId = ws.id,
  ) =>
    app.inject({
      method: 'POST',
      url: mcpUrl(workspaceId),
      headers: { accept: ACCEPT, ...headers },
      payload,
    });
  const bearer = (token = grant.token) => ({ authorization: `Bearer ${token}` });

  it('um cliente MCP conecta, lista as ferramentas e chama listar_ciclos', async () => {
    const dez = await makeCycle(ws, {
      label: 'dez-26',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const other = await makeWorkspace(owner, 'Outro');
    await makeCycle(other, {
      label: 'de-outro-espaco',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
    });

    const client = await connectAgent(app, ws.id, grant.token);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(TOOLS.length);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(JSON.stringify(tools)).not.toContain('workspace_id');

    const res = await client.callTool({ name: 'listar_ciclos', arguments: { status: 'open' } });
    expect(res.isError ?? false).toBe(false);
    expect(res.structuredContent).toMatchObject({
      cycles: [{ id: dez.id, name: 'dez-26', status: 'open' }],
    });
    expect(res.content).toEqual([{ type: 'text', text: JSON.stringify(res.structuredContent) }]);
    await client.close();
  });

  it('token ausente, inválido, vencido, revogado ou de outro espaço: 401 com WWW-Authenticate', async () => {
    const refused = async (headers: Record<string, string>, workspaceId = ws.id) => {
      const res = await post(headers, CALL, workspaceId);
      expect(res.statusCode, res.body).toBe(401);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('UNAUTHENTICATED');
      return res.headers['www-authenticate'];
    };
    const metadata = (id: string) =>
      `resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp/workspaces/${id}"`;
    const invalid = `Bearer error="invalid_token", ${metadata(ws.id)}, scope="finance:read"`;

    expect((await post(bearer())).statusCode).toBe(200);
    expect(await refused({})).toBe(`Bearer ${metadata(ws.id)}, scope="finance:read"`);
    expect(await refused(bearer('agt_nao-existe'))).toBe(invalid);
    const other = await makeWorkspace(owner, 'Outro');
    expect(await refused(bearer(), other.id)).toBe(invalid.replace(ws.id, other.id));
    expect(await refused(bearer(), 'nao-e-uuid')).toBe(
      'Bearer error="invalid_token", scope="finance:read"',
    );

    const expired = await agentToken(app, owner, ws.id);
    await asOwner(
      `UPDATE agent_grants SET created_at = now() - interval '2 days',
                       expires_at = now() - interval '1 second' WHERE id = $1`,
      [expired.id],
    );
    expect(await refused(bearer(expired.token))).toBe(invalid);

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${ws.id}/agent-grants/${grant.id}`,
      headers: await login(owner),
    });
    expect(revoked.statusCode).toBe(204);
    expect(await refused(bearer())).toBe(invalid);
  });

  it('quem sai do espaço perde o agente na chamada seguinte', async () => {
    const editor = await makeUser();
    await addMember(ws, editor, 'editor');
    const { token } = await agentToken(app, editor, ws.id);
    expect((await post(bearer(token))).statusCode).toBe(200);

    await asOwner(`DELETE FROM workspace_members WHERE user_id = $1`, [editor.id]);
    expect((await post(bearer(token))).statusCode).toBe(401);
  });

  it('o token do app não serve em /mcp, nem o de agente em /v1', async () => {
    expect((await post(await login(owner))).statusCode).toBe(401);
    for (const url of ['/v1/me', `/v1/workspaces/${ws.id}/cycles`]) {
      expect((await app.inject({ url, headers: bearer() })).statusCode).toBe(401);
    }
  });

  it('Origin de navegador fora da lista: 403; na lista, passa', async () => {
    const origin = (value: string) => post({ ...bearer(), origin: value });
    expect((await origin('https://site-qualquer.example')).statusCode).toBe(403);
    expect((await origin('null')).statusCode).toBe(403);
    expect((await origin('http://localhost:5173')).statusCode).toBe(200);
  });

  it('sem sessão, sem lote e sem canal aberto', async () => {
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await app.inject({
        method,
        url: mcpUrl(ws.id),
        headers: { ...bearer(), accept: ACCEPT },
      });
      expect(res.statusCode).toBe(405);
    }
    expect((await post(bearer(), [CALL, CALL])).statusCode).toBe(400);

    const listen = await post(
      {
        ...bearer(),
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'subscriptions/listen',
      },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'subscriptions/listen',
        params: {
          notifications: { toolsListChanged: true },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'teste', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
    );
    expect(listen.body).toContain('limit reached');
  });

  it('60 chamadas por minuto por credencial, sem afetar a outra nem o app', async () => {
    const other = await agentToken(app, owner, ws.id);
    for (let i = 0; i < 60; i++) expect((await post(bearer())).statusCode).toBe(200);

    const res = await post(bearer());
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    expect((await post(bearer(other.token))).statusCode).toBe(200);
    const me = await app.inject({ url: '/v1/me', headers: await login(owner) });
    expect(me.statusCode).toBe(200);
    expect(me.headers['x-ratelimit-remaining']).toBe('297');
  });

  it('o log diz credencial, ferramenta, duração e resultado, nunca argumentos nem respostas', async () => {
    await makeCycle(ws, {
      label: 'ciclo-secreto',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
    });
    const call = (params: object) => post(bearer(), { ...CALL, params });
    expect((await call(CALL.params)).body).toContain('ciclo-secreto');
    await call({ name: 'listar_ciclos', arguments: { status: 'argumento-secreto' } });
    await call({ name: 'nome-secreto' });

    const lines = raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.filter((l) => l.msg === 'ferramenta de agente')).toMatchObject([
      { grant_id: grant.id, tool: 'listar_ciclos', ms: expect.any(Number) as number, result: 'ok' },
      { grant_id: grant.id, tool: 'listar_ciclos', result: 'VALIDATION_ERROR' },
      { grant_id: grant.id, tool: 'desconhecida', result: 'refused' },
    ]);
    expect(raw).not.toContain('secreto');
    expect(raw).not.toContain(grant.token);
  });

  it('anota o último uso no máximo uma vez por minuto', async () => {
    const lastUse = async () => {
      const { rows } = await asOwner<{ last_used_at: Date | null }>(
        `SELECT last_used_at FROM agent_grants WHERE id = $1`,
        [grant.id],
      );
      return rows[0]!.last_used_at?.getTime();
    };
    expect(await lastUse()).toBeUndefined();
    await post(bearer());
    const first = await lastUse();
    expect(first).toBeDefined();
    await post(bearer());
    expect(await lastUse()).toBe(first);

    await asOwner(`UPDATE agent_grants SET last_used_at = now() - interval '2 minutes'`);
    await post(bearer());
    expect(await lastUse()).toBeGreaterThan(first! - 1);
  });

  describe('runTool', () => {
    const fake = (run: (ctx: WsCtx) => Promise<Record<string, never>>) =>
      defineTool({
        name: 'teste',
        title: 'Teste',
        description: 'Teste',
        scope: 'finance:read',
        usesPointOfView: false,
        input: z.object({}),
        output: z.object({}),
        run,
      });
    const session = (user = owner): ToolSession => ({
      log: app.log,
      requestId: 'req-mcp',
      agent: {
        id: grant.id,
        user_id: user.id,
        workspace_id: ws.id,
        scopes: ['finance:read'],
        touch: false,
      },
    });

    it('uma ferramenta de leitura que tenta gravar falha no banco', async () => {
      const insert = fake(async ({ tx, ws }) => {
        await tx.query(`INSERT INTO people (workspace_id, name) VALUES ($1, 'Intrusa')`, [ws.id]);
        return {};
      });
      const s = session();
      expect(await runTool(insert, s, {})).toEqual({ error: 'Erro inesperado.' });
      expect(s.result).toBe('INTERNAL');
      expect(raw).toContain('read-only transaction');
      const { rows } = await asOwner(`SELECT 1 FROM people WHERE name = 'Intrusa'`);
      expect(rows).toEqual([]);
    });

    it('passou do tempo: erro na hora, e a transação não continua', async () => {
      let after = false;
      const slow = fake(async ({ tx }) => {
        await tx.query('SELECT pg_sleep(0.3)');
        await tx.query('SELECT 1');
        after = true;
        return {};
      });
      const s = session();
      expect(await runTool(slow, s, {}, 50)).toEqual({
        error: 'A operação demorou demais. Tente novamente.',
      });
      expect(s.result).toBe('TIMEOUT');
      await new Promise((r) => setTimeout(r, 500));
      expect(after).toBe(false);
    });

    it('quem não é membro não roda nada', async () => {
      const s = session(await makeUser());
      expect(
        await runTool(
          fake(() => Promise.resolve({})),
          s,
          {},
        ),
      ).toEqual({
        error: 'Espaço não encontrado.',
      });
    });
  });
});
