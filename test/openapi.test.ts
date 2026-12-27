import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import type { App } from '../src/app.js';
import { ERROR_CODES, MESSAGES } from '../src/lib/errors.js';
import { ErrorResponse, errorResponses } from '../src/lib/schemas.js';
import { OPENAPI_TAGS } from '../src/plugins/openapi.js';
import { buildTestApp } from './helpers/app.js';

interface Operation {
  summary?: string;
  tags?: string[];
  security?: unknown[];
  responses?: Record<string, { content?: Record<string, { schema?: unknown }> }>;
}
interface Spec {
  openapi: string;
  info: { title: string; version: string };
  security?: unknown[];
  tags?: { name: string }[];
  components?: { schemas?: Record<string, unknown> };
  paths: Record<string, Record<string, Operation>>;
}

const spec = (app: App) => app.swagger() as unknown as Spec;

/** `/v1/workspaces/:workspaceId/people/:id` → `/v1/workspaces/{workspaceId}/people/{id}`. */
const toOpenApiPath = (url: string) => url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

/**
 * Fora do contrato de propósito: `/mcp` fala MCP, e os agentes descobrem as ferramentas pelo próprio
 * protocolo (`tools/list`), não pelo OpenAPI (BE-163).
 */
const NOT_IN_CONTRACT = [
  '/mcp/workspaces/:workspaceId',
  // Descoberta e autorização seguem o OAuth, que já define o contrato (BE-165).
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource/mcp/workspaces/:workspaceId',
  '/oauth/authorize',
  '/oauth/token',
  '/oauth/revoke',
];

/** Rotas registradas (sem HEAD, que o Fastify cria sozinho para cada GET). */
const registered = (app: App) =>
  app.registeredRoutes
    .filter((r) => r.method !== 'HEAD' && !NOT_IN_CONTRACT.includes(r.url))
    .map((r) => `${r.method} ${toOpenApiPath(r.url)}`)
    .sort();

const documented = (s: Spec) =>
  Object.entries(s.paths)
    .flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`))
    .sort();

const operations = (s: Spec) =>
  Object.entries(s.paths).flatMap(([path, ops]) =>
    Object.entries(ops).map(([method, op]) => ({ route: `${method.toUpperCase()} ${path}`, op })),
  );

describe('OpenAPI (BE-009)', () => {
  let app: App | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('toda rota registrada está no openapi.json, e só elas', async () => {
    app = await buildTestApp();
    await app.ready();
    const routes = registered(app);
    expect(routes).toContain('GET /health');

    const docs = documented(spec(app));
    expect({ faltam: routes.filter((r) => !docs.includes(r)) }).toEqual({ faltam: [] });
    expect({ sobram: docs.filter((r) => !routes.includes(r)) }).toEqual({ sobram: [] });
  });

  it('rota nova registrada depois do plugin também entra no contrato', async () => {
    app = await buildTestApp();
    app.get(
      '/v1/exemplo/:id',
      {
        schema: {
          summary: 'Rota de exemplo',
          tags: ['accounts'],
          params: z.object({ id: z.uuid() }),
          response: { 200: z.object({ ok: z.boolean() }), ...errorResponses(404) },
        },
      },
      () => ({ ok: true }),
    );
    await app.ready();

    const s = spec(app);
    expect(registered(app)).toContain('GET /v1/exemplo/{id}');
    expect(documented(s)).toContain('GET /v1/exemplo/{id}');
    // Rota protegida herda o `security` global (bearer); não declara o seu.
    expect(s.paths['/v1/exemplo/{id}']?.get?.security).toBeUndefined();
  });

  it('toda operação tem summary e ao menos uma tag conhecida', async () => {
    app = await buildTestApp();
    await app.ready();
    const known = OPENAPI_TAGS.map((t) => t.name as string);
    const problems = operations(spec(app)).flatMap(({ route, op }) => [
      ...(op.summary ? [] : [`${route}: sem summary`]),
      ...((op.tags ?? []).length > 0 ? [] : [`${route}: sem tags`]),
      ...(op.tags ?? []).filter((t) => !known.includes(t)).map((t) => `${route}: tag ${t}`),
    ]);
    expect(problems).toEqual([]);
  });

  it('toda escrita em {ws} declara 409: o espaço pode estar arquivado (BE-180)', async () => {
    app = await buildTestApp();
    await app.ready();
    const missing = operations(spec(app))
      .filter(({ route }) => /^(?!GET )\w+ \/v1\/workspaces\/\{workspaceId\}/.test(route))
      .filter(({ op }) => !op.responses?.['409'])
      .map(({ route }) => route);
    expect(missing).toEqual([]);
  });

  it('cabeçalho: OpenAPI 3.1, nome do app, versão do package.json, bearer global e tags por módulo', async () => {
    app = await buildTestApp();
    await app.ready();
    const s = spec(app);
    expect(s.openapi).toBe('3.1.0');
    expect(s.info.title).toBe('Tudo Acertado API');
    expect(s.info.version).toBe(pkg.version);
    expect(s.security).toEqual([{ bearer: [] }]);
    expect(s.tags?.map((t) => t.name)).toEqual(OPENAPI_TAGS.map((t) => t.name));
  });

  it('rota pública sai com security: [] (sem cadeado)', async () => {
    app = await buildTestApp();
    await app.ready();
    expect(spec(app).paths['/health']?.get?.security).toEqual([]);
  });

  it('schema com .meta({ id }) vira $ref em components.schemas', async () => {
    app = await buildTestApp();
    app.get(
      '/v1/exemplo',
      {
        schema: {
          summary: 'Rota de exemplo',
          tags: ['accounts'],
          response: { 200: z.object({ ok: z.boolean() }), ...errorResponses(400, 404) },
        },
      },
      () => ({ ok: true }),
    );
    await app.ready();

    const s = spec(app);
    expect(s.components?.schemas).toHaveProperty('ErrorResponse');
    const res404 = s.paths['/v1/exemplo']?.get?.responses?.['404'];
    expect(res404?.content?.['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/ErrorResponse',
    });
  });

  it('ErrorResponse aceita o corpo de erro que a API devolve', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/nao-existe' });
    expect(res.statusCode).toBe(404);
    expect(ErrorResponse.safeParse(res.json()).success).toBe(true);
  });

  it('ErrorResponse.error.code é um enum com todo o catálogo de erros (#91)', async () => {
    app = await buildTestApp();
    await app.ready();
    const schema = spec(app).components?.schemas?.ErrorResponse as {
      properties: { error: { properties: { code: { type: string; enum: string[] } } } };
    };
    const code = schema.properties.error.properties.code;
    expect(code.type).toBe('string');
    expect(code.enum).toEqual(Object.keys(MESSAGES));
    expect(ERROR_CODES).toEqual(Object.keys(MESSAGES));
    expect(
      ErrorResponse.safeParse({ error: { code: 'NAO_EXISTE', message: 'x', request_id: 'r' } })
        .success,
    ).toBe(false);
  });

  it('toda rota de /v1 declara respostas de erro, todas apontando para ErrorResponse (#91)', async () => {
    app = await buildTestApp();
    await app.ready();
    const problems: string[] = [];
    for (const { route, op } of operations(spec(app))) {
      if (!route.includes(' /v1/')) continue;
      const errors = Object.entries(op.responses ?? {}).filter(([status]) => /^[45]/.test(status));
      if (errors.length === 0) problems.push(`${route}: sem resposta de erro`);
      for (const [status, res] of errors) {
        const ref = (res.content?.['application/json']?.schema as { $ref?: string } | undefined)
          ?.$ref;
        if (ref !== '#/components/schemas/ErrorResponse') problems.push(`${route} ${status}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('GET /docs e /docs/openapi.json (BE-009)', () => {
  let app: App | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('com DOCS_ENABLED: UI e arquivo respondem sem token', async () => {
    app = await buildTestApp({ DOCS_ENABLED: 'true' });

    const ui = await app.inject({ method: 'GET', url: '/docs' });
    expect(ui.statusCode).toBeLessThan(400);
    const page = ui.statusCode >= 300 ? await app.inject({ method: 'GET', url: '/docs/' }) : ui;
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);

    const file = await app.inject({ method: 'GET', url: '/docs/openapi.json' });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toMatch(/application\/json/);
    const body = file.json<Spec>();
    expect(body.openapi).toBe('3.1.0');
    expect(body.paths).toHaveProperty('/health');
  });

  it('as rotas de /docs não aparecem no próprio contrato', async () => {
    app = await buildTestApp({ DOCS_ENABLED: 'true' });
    await app.ready();
    expect(Object.keys(spec(app).paths).filter((p) => p.startsWith('/docs'))).toEqual([]);
  });

  it('sem DOCS_ENABLED (padrão em produção): /docs e /docs/openapi.json dão 404', async () => {
    app = await buildTestApp({ NODE_ENV: 'production' });
    for (const url of ['/docs', '/docs/', '/docs/openapi.json', '/docs/json']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
    }
    // O contrato continua disponível para o `npm run openapi`.
    await app.ready();
    expect(spec(app).paths).toHaveProperty('/health');
  });

  it('corpo que aceita null sai opcional; os outros continuam obrigatórios', async () => {
    app = await buildTestApp();
    await app.ready();
    const paths = spec(app).paths as unknown as Record<
      string,
      Record<string, { requestBody?: { required?: boolean } }>
    >;
    expect(paths['/v1/auth/logout']?.post?.requestBody?.required).toBe(false);
    expect(paths['/v1/auth/login']?.post?.requestBody?.required).toBe(true);
  });
});
