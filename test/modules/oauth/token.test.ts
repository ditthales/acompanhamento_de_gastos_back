import { auth, type OAuthClientProvider, type OAuthTokens } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../src/app.js';
import { TOOLS } from '../../../src/modules/mcp/tools/index.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeUser, makeWorkspace } from '../../helpers/factories.js';
import { connectAgent, mcpUrl } from '../../helpers/mcp.js';
import {
  authorizedCode,
  CLIENT_DOCUMENT,
  CLIENT_ID,
  REDIRECT_URI,
  resourceOf,
  VERIFIER,
} from '../../helpers/oauth.js';

vi.mock('../../../src/modules/oauth/download.js', () => ({
  downloadJson: () => Promise.resolve(CLIENT_DOCUMENT),
}));

interface Tokens {
  access_token: string;
  refresh_token: string;
}

describe('OAuth: tokens (BE-166)', () => {
  let app: App;
  let owner: { id: string };
  let ws: { id: string };

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    owner = await makeUser();
    ws = await makeWorkspace(owner, 'Casa');
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (path: string, fields: Record<string, string | undefined>) => {
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) {
      if (value !== undefined) body.set(name, value);
    }
    return app.inject({
      method: 'POST',
      url: path,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: body.toString(),
    });
  };
  const exchange = (code: string, overrides: Record<string, string | undefined> = {}) =>
    post('/oauth/token', {
      grant_type: 'authorization_code',
      code,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
      resource: resourceOf(app, ws.id),
      ...overrides,
    });
  const refresh = (token: string, overrides: Record<string, string | undefined> = {}) =>
    post('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: token,
      client_id: CLIENT_ID,
      resource: resourceOf(app, ws.id),
      ...overrides,
    });
  const connect = async () =>
    (await exchange(await authorizedCode(app, owner, ws.id))).json<Tokens>();
  const callMcp = async (token: string, workspaceId = ws.id) =>
    (
      await app.inject({
        method: 'POST',
        url: mcpUrl(workspaceId),
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
    ).statusCode;
  const age = (seconds: number) =>
    asOwner(`UPDATE agent_tokens SET used_at = used_at - make_interval(secs => $1)`, [seconds]);

  it('o cliente do SDK faz o caminho todo: descobre, autoriza, troca o código, usa e renova', async () => {
    let saved: OAuthTokens | undefined;
    let verifier = '';
    let page: URL | undefined;
    const provider: OAuthClientProvider = {
      redirectUrl: REDIRECT_URI,
      clientMetadataUrl: CLIENT_ID,
      clientMetadata: CLIENT_DOCUMENT,
      state: () => 'estado-1',
      clientInformation: () => ({ client_id: CLIENT_ID }),
      tokens: () => saved,
      saveTokens: (tokens) => void (saved = tokens),
      redirectToAuthorization: (url) => void (page = url),
      saveCodeVerifier: (value) => void (verifier = value),
      codeVerifier: () => verifier,
    };
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const payload = await req.text();
      const url = new URL(req.url);
      const res = await app.inject({
        method: req.method as 'GET' | 'POST',
        url: url.pathname + url.search,
        headers: Object.fromEntries(req.headers),
        ...(payload ? { payload } : {}),
      });
      return new Response(res.body, {
        status: res.statusCode,
        headers: { 'content-type': String(res.headers['content-type']) },
      });
    };
    const options = { serverUrl: resourceOf(app, ws.id), fetchFn };

    expect(await auth(provider, options)).toBe('REDIRECT');
    const code = await authorizedCode(
      app,
      owner,
      ws.id,
      Object.fromEntries(page!.searchParams.entries()),
    );
    expect(
      await auth(provider, { ...options, authorizationCode: code, iss: app.config.apiUrl }),
    ).toBe('AUTHORIZED');
    const first = saved!.access_token;
    const client = await connectAgent(app, ws.id, first);
    expect((await client.listTools()).tools).toHaveLength(TOOLS.length);
    await client.close();

    expect(await auth(provider, options)).toBe('AUTHORIZED');
    expect(saved!.access_token).not.toBe(first);
    expect(await callMcp(saved!.access_token)).toBe(200);
  });

  it('a resposta segue o OAuth, e os tokens não ficam guardados em claro', async () => {
    const res = await exchange(await authorizedCode(app, owner, ws.id));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const tokens = res.json<Tokens>();
    expect(tokens).toEqual({
      access_token: expect.stringMatching(/^agt_[\w-]{43}$/) as string,
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: expect.stringMatching(/^agr_[\w-]{43}$/) as string,
      scope: 'finance:read',
    });
    const stored = JSON.stringify((await asOwner(`SELECT * FROM agent_tokens`)).rows);
    expect(stored).not.toContain(tokens.access_token);
    expect(stored).not.toContain(tokens.refresh_token);
  });

  it('erros no formato do OAuth', async () => {
    const code = await authorizedCode(app, owner, ws.id);
    const other = await makeWorkspace(owner, 'Outro');
    for (const [overrides, status, error] of [
      [{ code: 'nao-existe' }, 400, 'invalid_grant'],
      [{ code_verifier: `${VERIFIER}x` }, 400, 'invalid_grant'],
      [{ client_id: 'https://outro.example/cliente.json' }, 400, 'invalid_grant'],
      [{ redirect_uri: `${REDIRECT_URI}/` }, 400, 'invalid_grant'],
      [{ resource: resourceOf(app, other.id) }, 400, 'invalid_grant'],
      [{ resource: 'https://mau.example/mcp' }, 400, 'invalid_target'],
      [{ client_id: 'qualquer' }, 401, 'invalid_client'],
      [{ code_verifier: undefined }, 400, 'invalid_request'],
      [{ client_id: undefined }, 400, 'invalid_request'],
      [{ grant_type: undefined }, 400, 'invalid_request'],
      [{ grant_type: 'password' }, 400, 'unsupported_grant_type'],
    ] as [Record<string, string | undefined>, number, string][]) {
      const res = await exchange(code, overrides);
      expect(res.statusCode, JSON.stringify(overrides)).toBe(status);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toEqual({ error, error_description: expect.any(String) as string });
    }

    const json = await app.inject({ method: 'POST', url: '/oauth/token', payload: { code } });
    expect(json.statusCode).toBe(400);
    expect(json.json()).toMatchObject({ error: 'invalid_request' });
    const repeated = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `client_id=${encodeURIComponent(CLIENT_ID)}&grant_type=refresh_token&grant_type=password`,
    });
    expect(repeated.json()).toMatchObject({ error: 'invalid_request' });

    // Nada disso gastou o código, mas o prazo dele sim.
    await asOwner(`UPDATE oauth_codes SET expires_at = now()`);
    expect((await exchange(code)).json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('muitas chamadas seguidas: 429 no formato do OAuth, com Retry-After', async () => {
    for (let i = 0; i < 60; i++) await refresh('nao-existe');
    const res = await refresh('nao-existe');
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('o código usado de novo derruba os tokens que ele gerou', async () => {
    const code = await authorizedCode(app, owner, ws.id);
    const { access_token, refresh_token } = (await exchange(code)).json<Tokens>();
    expect(await callMcp(access_token)).toBe(200);
    expect((await exchange(code)).statusCode).toBe(400);
    expect(await callMcp(access_token)).toBe(401);
    expect((await refresh(refresh_token)).statusCode).toBe(400);
  });

  it('o token de acesso vale 1 hora, só no espaço dele, e o de renovação não abre o /mcp', async () => {
    const other = await makeWorkspace(owner, 'Outro');
    const { access_token, refresh_token } = await connect();
    expect(await callMcp(access_token)).toBe(200);
    expect(await callMcp(access_token, other.id)).not.toBe(200);
    expect(await callMcp(refresh_token)).toBe(401);

    await asOwner(
      `UPDATE agent_tokens SET expires_at = expires_at - interval '1 hour' WHERE kind = 'access'`,
    );
    expect(await callMcp(access_token)).toBe(401);
    expect((await refresh(refresh_token)).statusCode).toBe(200);
  });

  it('renovar troca os dois tokens e adia o fim da autorização', async () => {
    const first = await connect();
    await asOwner(`UPDATE agent_grants SET expires_at = now() + interval '1 day'`);
    const second = (await refresh(first.refresh_token)).json<Tokens>();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await callMcp(second.access_token)).toBe(200);
    const { rows } = await asOwner<{ days: number }>(
      `SELECT round(extract(epoch FROM expires_at - now()) / 86400)::int AS days FROM agent_grants`,
    );
    expect(rows).toEqual([{ days: 30 }]);
  });

  it('renovação repetida: dentro da tolerância vale; depois dela, revoga a autorização', async () => {
    const first = await connect();
    const [a, b] = await Promise.all([refresh(first.refresh_token), refresh(first.refresh_token)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const latest = b.json<Tokens>();
    expect(await callMcp(latest.access_token)).toBe(200);

    await age(11);
    expect((await refresh(first.refresh_token)).json()).toMatchObject({ error: 'invalid_grant' });
    expect(await callMcp(latest.access_token)).toBe(401);
    expect((await refresh(latest.refresh_token)).statusCode).toBe(400);
  });

  it('renovar com outro cliente ou outro espaço é recusado, sem gastar o token', async () => {
    const other = await makeWorkspace(owner, 'Outro');
    const { access_token, refresh_token } = await connect();
    const refused = [
      await refresh(refresh_token, { client_id: 'https://outro.example/cliente.json' }),
      await refresh(refresh_token, { resource: resourceOf(app, other.id) }),
      await refresh(access_token),
    ];
    for (const res of refused) expect(res.json()).toMatchObject({ error: 'invalid_grant' });
    await age(11);
    expect((await refresh(refresh_token, { resource: undefined })).statusCode).toBe(200);
  });

  it('30 dias sem renovar, ou conta excluída: acabou', async () => {
    const idle = await connect();
    await asOwner(`UPDATE agent_tokens SET expires_at = now() WHERE kind = 'refresh'`);
    expect((await refresh(idle.refresh_token)).statusCode).toBe(400);

    const active = await connect();
    await asOwner(`UPDATE users SET deleted_at = now() WHERE id = $1`, [owner.id]);
    expect((await refresh(active.refresh_token)).statusCode).toBe(400);
    expect(await callMcp(active.access_token)).toBe(401);
  });

  it('revogar na lista corta na hora, mesmo com o token de acesso no prazo', async () => {
    const { access_token, refresh_token } = await connect();
    const headers = await login(owner);
    const url = `/v1/workspaces/${ws.id}/agent-grants`;
    const { items } = (await app.inject({ url, headers })).json<{ items: { id: string }[] }>();
    const res = await app.inject({ method: 'DELETE', url: `${url}/${items[0]!.id}`, headers });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await callMcp(access_token)).toBe(401);
    expect((await refresh(refresh_token)).statusCode).toBe(400);
  });

  it.each(['access_token', 'refresh_token'] as const)(
    '/oauth/revoke com o %s desconecta, e só para o próprio cliente',
    async (which) => {
      const tokens = await connect();
      const revoke = (client_id: string, token = tokens[which]) =>
        post('/oauth/revoke', { token, client_id });
      expect((await revoke('https://outro.example/cliente.json')).statusCode).toBe(200);
      expect((await revoke(CLIENT_ID, 'nao-existe')).statusCode).toBe(200);
      expect(await callMcp(tokens.access_token)).toBe(200);

      expect((await revoke(CLIENT_ID)).statusCode).toBe(200);
      expect(await callMcp(tokens.access_token)).toBe(401);
      expect((await refresh(tokens.refresh_token)).statusCode).toBe(400);
    },
  );
});
