import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { buildTestApp } from '../helpers/app.js';

const ALLOWED = 'http://localhost:5173';
const OTHER = 'https://malicioso.example.com';

describe('CORS (BE-010)', () => {
  let app: App;

  beforeEach(async () => {
    app = await buildTestApp({ CORS_ORIGINS: `${ALLOWED}, https://app.exemplo.com` });
  });

  afterEach(async () => {
    await app.close();
  });

  it('origem fora da lista não recebe Access-Control-Allow-Origin', async () => {
    const res = await app.inject({ method: 'GET', url: '/health', headers: { origin: OTHER } });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('origem da lista recebe o cabeçalho e Access-Control-Allow-Credentials: true', async () => {
    for (const origin of [ALLOWED, 'https://app.exemplo.com']) {
      const res = await app.inject({ method: 'GET', url: '/health', headers: { origin } });
      expect(res.headers['access-control-allow-origin']).toBe(origin);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
      expect(res.headers['access-control-expose-headers']).toBe(
        'X-Request-Id, Location, Retry-After, Content-Disposition',
      );
    }
  });

  it('preflight de rota protegida responde 204 sem exigir token', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/v1/workspaces/00000000-0000-4000-8000-000000000001/people',
      headers: {
        origin: ALLOWED,
        'access-control-request-method': 'PATCH',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(res.headers['access-control-allow-methods']).toBe('GET, POST, PUT, PATCH, DELETE');
    expect(res.headers['access-control-allow-headers']).toBe(
      'Authorization, Content-Type, X-Requested-With, X-Request-Id',
    );
    expect(res.headers['access-control-max-age']).toBe('600');
  });

  it('preflight de origem fora da lista não libera nada', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/health',
      headers: { origin: OTHER, 'access-control-request-method': 'GET' },
    });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('cabeçalhos de segurança (BE-010)', () => {
  let app: App | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('respostas da API saem com os cabeçalhos do helmet', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/nao-existe' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['strict-transport-security']).toMatch(/max-age=\d+/);
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('a Swagger UI funciona com a CSP padrão: nenhum script inline', async () => {
    app = await buildTestApp({ DOCS_ENABLED: 'true' });
    const res = await app.inject({ method: 'GET', url: '/docs' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    const scripts = [...res.body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, content] of scripts) {
      expect(attrs).toMatch(/\bsrc=/);
      expect(content?.trim()).toBe('');
    }
  });
});
