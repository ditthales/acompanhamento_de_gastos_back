import type { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';
import { withUserTx } from '../db/tx.js';
import { ApiError } from '../lib/errors.js';
import { isWorkspaceRoute, WS_PREFIX } from './workspace.js';

/** O que fica sob `{ws}`, mas é da conta e dos acessos, e não dos dados. */
const ACCOUNT_ROUTES = ['agent-grants', 'members', 'invitations'].map((r) => `${WS_PREFIX}/${r}`);
const READ_ONLY = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Rotas que podem afetar a conta: escrita fora de `{ws}`, no próprio espaço ou nos acessos a ele. */
const mustDecide = (method: string, url: string) =>
  !READ_ONLY.has(method) &&
  (!isWorkspaceRoute(url) ||
    url === WS_PREFIX ||
    ACCOUNT_ROUTES.some((route) => url.startsWith(route)));

/**
 * O que a conta de demonstração não pode mudar (BE-193, D-032): a senha, a conta e os acessos, porque
 * todos os visitantes a dividem. Os dados do espaço ela muda à vontade.
 *
 * Rota com `config: { demo: 'blocked' }` responde `403 DEMO_ACCOUNT`. A consulta a `is_demo` é feita só
 * nessas rotas, e na hora: num claim do token, ela ficaria desatualizada.
 *
 * Rota que pode afetar a conta e não diz `allowed` nem `blocked` entra em `demoUndecidedRoutes`, e um
 * teste falha.
 */
const demoPlugin: FastifyPluginCallback = (app, _opts, done) => {
  const undecided: string[] = [];
  app.decorate('demoUndecidedRoutes', undecided);

  app.addHook('onRoute', (route) => {
    const config = route.config as { demo?: string; public?: boolean } | undefined;
    if (config?.demo === 'blocked' && config.public === true) {
      // Sem login não há quem conferir: a regra fica no serviço da rota.
      throw new Error(`${String(route.method)} ${route.url}: rota pública não pode ser blocked`);
    }
    if (config?.demo) return;
    for (const method of [route.method].flat()) {
      if (mustDecide(method, route.url)) undecided.push(`${method} ${route.url}`);
    }
  });

  app.addHook('preHandler', async (req) => {
    if (req.routeOptions.config.demo !== 'blocked') return;
    const isDemo = await withUserTx(req.user.id, async (tx) => {
      const { rows } = await tx.query<{ is_demo: boolean }>(
        'SELECT is_demo FROM users WHERE id = current_app_user()',
      );
      return rows[0]?.is_demo;
    });
    if (isDemo) throw new ApiError(403, 'DEMO_ACCOUNT');
  });

  done();
};

export default fp(demoPlugin, { name: 'demo', fastify: '5.x', dependencies: ['auth'] });

declare module 'fastify' {
  interface FastifyInstance {
    /** Rotas que podem afetar a conta e não declararam `config.demo` (o teste lê esta lista). */
    demoUndecidedRoutes: readonly string[];
  }
  interface FastifyContextConfig {
    /** Na conta de demonstração: `'blocked'` responde `403 DEMO_ACCOUNT` (BE-193). */
    demo?: 'allowed' | 'blocked';
  }
}
