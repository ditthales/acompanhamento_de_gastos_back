import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { WS_PREFIX } from '../src/plugins/workspace.js';
import { buildTestApp } from './helpers/app.js';
import { ROUTE_ROLES } from './route-roles.js';

/** `GET /v1/workspaces/:workspaceId/people` → `GET {ws}/people`. */
const key = (method: string, url: string) => `${method} ${url.replace(WS_PREFIX, '{ws}')}`;

describe('cobertura de minRole nas rotas de workspace (BE-007)', () => {
  let app: App;

  beforeAll(async () => {
    app = await buildTestApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('toda rota registrada sob {ws} está no mapa de endpoints, com o mesmo papel', () => {
    // HEAD é criado automaticamente pelo Fastify para cada GET.
    const registered = app.workspaceRoutes.filter((r) => r.method !== 'HEAD');
    const wrong = registered
      .map((r) => ({ route: key(r.method, r.url), declared: r.minRole }))
      .filter(({ route, declared }) => ROUTE_ROLES[route] !== declared)
      .map(({ route, declared }) => `${route}: declarado ${declared}, mapa ${ROUTE_ROLES[route]}`);
    expect(wrong).toEqual([]);
  });

  it('as chaves do mapa usam o formato esperado', () => {
    for (const route of Object.keys(ROUTE_ROLES)) {
      expect(route).toMatch(/^(GET|POST|PUT|PATCH|DELETE) \{ws\}(\/[a-zA-Z:-]+)*$/);
    }
  });
});
