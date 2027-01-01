import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../src/app.js';
import { redeemCode, type CodeExchange } from '../../../src/modules/oauth/service.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeUser, makeWorkspace } from '../../helpers/factories.js';
import { agentToken } from '../../helpers/mcp.js';
import {
  authorizedCode,
  authorizeParams,
  CLIENT_DOCUMENT,
  CLIENT_ID,
  getAuthorize,
  REDIRECT_URI,
  resourceOf,
  VERIFIER,
} from '../../helpers/oauth.js';

const download = vi.hoisted(() => vi.fn<(url: URL) => Promise<unknown>>());
vi.mock('../../../src/modules/oauth/download.js', () => ({ downloadJson: download }));

describe('OAuth: descoberta e autorização (BE-165)', () => {
  let app: App;
  let owner: { id: string; email: string };
  let ws: { id: string };

  beforeEach(async () => {
    await resetDb();
    download.mockReset().mockResolvedValue(CLIENT_DOCUMENT);
    app = await buildTestApp();
    owner = await makeUser();
    ws = await makeWorkspace(owner, 'Casa');
  });

  afterEach(async () => {
    await app.close();
  });

  const authorize = (overrides: Record<string, string | undefined> = {}) =>
    getAuthorize(app, { ...authorizeParams(app, ws.id), ...overrides });
  const requestId = async () =>
    new URL((await authorize()).headers.location!).searchParams.get('request')!;
  const see = async (user: { id: string }, id: string) =>
    app.inject({ url: `/v1/oauth/requests/${id}`, headers: await login(user) });
  const answer = async (user: { id: string }, id: string, approve: boolean) =>
    app.inject({
      method: 'POST',
      url: '/v1/oauth/consent',
      headers: await login(user),
      payload: { request_id: id, approve },
    });
  const codeOf = (res: { json: () => unknown }) =>
    (res.json() as { error: { code: string } }).error.code;

  it('do 401 do /mcp até o servidor de autorização', async () => {
    const refused = await app.inject({ method: 'POST', url: `/mcp/workspaces/${ws.id}` });
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(
      refused.headers['www-authenticate'] as string,
    )![1]!;
    const resource = (await app.inject({ url: new URL(metadataUrl).pathname })).json<{
      resource: string;
      authorization_servers: string[];
    }>();
    expect(resource).toMatchObject({
      resource: resourceOf(app, ws.id),
      authorization_servers: [app.config.apiUrl],
      scopes_supported: ['finance:read'],
    });
    const server = await app.inject({ url: '/.well-known/oauth-authorization-server' });
    expect(server.json()).toMatchObject({
      issuer: resource.authorization_servers[0],
      authorization_endpoint: `${app.config.apiUrl}/oauth/authorize`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
    });
  });

  it('autorizar: pedido, tela, consentimento e volta com o código', async () => {
    const res = await authorize();
    expect(res.statusCode, res.body).toBe(302);
    const page = new URL(res.headers.location!);
    expect(page.origin + page.pathname).toBe('http://localhost:5173/autorizar');
    expect(String(download.mock.calls[0]![0])).toBe(CLIENT_ID);

    const id = page.searchParams.get('request')!;
    const shown = await see(owner, id);
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json()).toMatchObject({
      id,
      client_name: 'Agente de teste',
      client_host: 'agente.example',
      redirect_host: 'agente.example',
      workspace: { id: ws.id, name: 'Casa' },
      scopes: ['finance:read'],
      idle_days: 30,
    });

    const consent = await answer(owner, id, true);
    expect(consent.statusCode, consent.body).toBe(200);
    expect(consent.headers['cache-control']).toBe('no-store');
    const back = new URL(consent.json<{ redirect_to: string }>().redirect_to);
    expect(back.origin + back.pathname).toBe(REDIRECT_URI);
    expect(back.searchParams.get('state')).toBe('estado-1');
    expect(back.searchParams.get('iss')).toBe(app.config.apiUrl);
    expect(back.searchParams.get('code')).toMatch(/^[\w-]{43}$/);

    // Uma resposta por pedido.
    expect((await answer(owner, id, true)).statusCode).toBe(404);
    expect((await see(owner, id)).statusCode).toBe(404);
  });

  it('recusar volta com access_denied e não gera código', async () => {
    const res = await answer(owner, await requestId(), false);
    const back = new URL(res.json<{ redirect_to: string }>().redirect_to);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('estado-1');
    expect(back.searchParams.has('code')).toBe(false);
    expect((await asOwner(`SELECT 1 FROM oauth_codes`)).rows).toEqual([]);
  });

  it('cliente ou volta que não conferem: erro na tela, sem redirecionar', async () => {
    const page = async (overrides: Record<string, string | undefined>) => {
      const res = await authorize(overrides);
      expect(res.statusCode, JSON.stringify(overrides)).toBe(400);
      expect(res.headers.location).toBeUndefined();
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      return res.body;
    };
    await page({ client_id: undefined });
    await page({ redirect_uri: undefined });
    await page({ client_id: 'http://agente.example/oauth/cliente.json' });
    await page({ client_id: 'https://outro.example/cliente.json' });
    for (const redirect_uri of [
      `${REDIRECT_URI}/`,
      `${REDIRECT_URI}x`,
      REDIRECT_URI.slice(0, -1),
    ]) {
      await page({ redirect_uri });
    }
    expect(await page({ redirect_uri: 'https://x.example/<script>' })).not.toContain('<script>');
    download.mockRejectedValue(new Error('endereço não público'));
    expect(await page({})).toContain('Não foi possível confirmar');

    const repeated = await app.inject({
      url: `/oauth/authorize?${new URLSearchParams(authorizeParams(app, ws.id)).toString()}&redirect_uri=https://mau.example`,
    });
    expect(repeated.statusCode).toBe(400);
  });

  it('os outros parâmetros, ausentes ou inválidos: o erro volta para o cliente', async () => {
    for (const [overrides, error] of [
      [{ response_type: undefined }, 'unsupported_response_type'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ state: undefined }, 'invalid_request'],
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ code_challenge: 'curto' }, 'invalid_request'],
      [{ code_challenge_method: undefined }, 'invalid_request'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ resource: undefined }, 'invalid_target'],
      [{ resource: `https://mau.example/mcp/workspaces/${ws.id}` }, 'invalid_target'],
      [{ resource: `${resourceOf(app, ws.id)}/` }, 'invalid_target'],
      [{ resource: resourceOf(app, 'x') }, 'invalid_target'],
      [{ scope: 'finance:write' }, 'invalid_scope'],
    ] as [Record<string, string | undefined>, string][]) {
      const res = await authorize(overrides);
      expect(res.statusCode, JSON.stringify(overrides)).toBe(302);
      const back = new URL(res.headers.location!);
      expect(back.origin + back.pathname).toBe(REDIRECT_URI);
      expect(back.searchParams.get('error'), JSON.stringify(overrides)).toBe(error);
      expect(back.searchParams.get('state')).toBe('state' in overrides ? null : 'estado-1');
    }
    expect((await asOwner(`SELECT 1 FROM oauth_requests`)).rows).toEqual([]);

    const noScope = await authorize({ scope: undefined });
    expect(noScope.headers.location).toContain('/autorizar?request=');
  });

  it('pedido vencido: 404 na tela e na resposta', async () => {
    const id = await requestId();
    await asOwner(`UPDATE oauth_requests SET expires_at = now() - interval '1 second'`);
    expect(codeOf(await see(owner, id))).toBe('NOT_FOUND');
    expect((await answer(owner, id, true)).statusCode).toBe(404);
    expect((await answer(owner, id, false)).statusCode).toBe(404);
  });

  it('sem acesso ao espaço não vê nem autoriza, mas pode recusar; viewer também não autoriza', async () => {
    const stranger = await makeUser();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const id = await requestId();

    expect(codeOf(await see(stranger, id))).toBe('WORKSPACE_NOT_FOUND');
    expect(codeOf(await answer(stranger, id, true))).toBe('WORKSPACE_NOT_FOUND');
    expect((await see(viewer, id)).statusCode).toBe(403);
    expect((await answer(viewer, id, true)).statusCode).toBe(403);
    expect((await app.inject({ url: `/v1/oauth/requests/${id}` })).statusCode).toBe(401);

    // As recusas acima não gastaram o pedido.
    expect((await see(owner, id)).statusCode).toBe(200);
    expect((await answer(stranger, id, false)).statusCode).toBe(200);
  });

  it('com 10 acessos ativos: 422, e o pedido continua de pé', async () => {
    const first = await agentToken(app, owner, ws.id);
    for (let i = 0; i < 9; i++) await agentToken(app, owner, ws.id);
    const id = await requestId();
    const res = await answer(owner, id, true);
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('too_many_agent_grants');
    await asOwner(`UPDATE agent_grants SET revoked_at = now() WHERE id = $1`, [first.id]);
    expect((await answer(owner, id, true)).statusCode).toBe(200);
  });

  describe('troca do código', () => {
    const exchange = (code: string, overrides: Partial<CodeExchange> = {}) =>
      redeemCode(app.config, {
        code,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        resource: resourceOf(app, ws.id),
        ...overrides,
      });
    const grants = async () =>
      (
        await asOwner<{ id: string; client_id: string; revoked: boolean }>(
          `SELECT id, client_id, revoked_at IS NOT NULL AS revoked FROM agent_grants`,
        )
      ).rows;

    it('gera a autorização, que aparece na lista, e avisa por e-mail', async () => {
      const grant = await exchange(await authorizedCode(app, owner, ws.id));
      expect(grant).toMatchObject({ scopes: ['finance:read'] });
      const list = await app.inject({
        url: `/v1/workspaces/${ws.id}/agent-grants`,
        headers: await login(owner),
      });
      expect(list.json()).toMatchObject({
        items: [
          {
            id: (await grants())[0]!.id,
            kind: 'oauth',
            name: 'Agente de teste',
            user_id: owner.id,
          },
        ],
      });
      const mail = await asOwner(
        `SELECT 1 FROM email_outbox WHERE template = 'agente_autorizado' AND to_email = $1`,
        [owner.email],
      );
      expect(mail.rows).toHaveLength(1);
    });

    it('preso a cliente, volta, PKCE e recurso; vencido não vale', async () => {
      const code = await authorizedCode(app, owner, ws.id);
      const other = await makeWorkspace(owner, 'Outro');
      expect(await exchange('nao-existe')).toBeUndefined();
      expect(await exchange(code, { client_id: 'https://outro.example/c' })).toBeUndefined();
      expect(await exchange(code, { redirect_uri: `${REDIRECT_URI}/` })).toBeUndefined();
      expect(await exchange(code, { code_verifier: `${VERIFIER}x` })).toBeUndefined();
      expect(await exchange(code, { resource: resourceOf(app, other.id) })).toBeUndefined();
      expect(await grants()).toEqual([]);

      await asOwner(`UPDATE oauth_codes SET expires_at = now()`);
      expect(await exchange(code)).toBeUndefined();
    });

    it('usado duas vezes: revoga o que ele gerou', async () => {
      const code = await authorizedCode(app, owner, ws.id);
      const [a, b] = await Promise.all([exchange(code), exchange(code)]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect(await grants()).toMatchObject([{ client_id: CLIENT_ID, revoked: true }]);
    });

    it('o código não fica guardado em claro', async () => {
      const code = await authorizedCode(app, owner, ws.id);
      const { rows } = await asOwner(`SELECT * FROM oauth_codes`);
      expect(JSON.stringify(rows)).not.toContain(code);
    });
  });
});
