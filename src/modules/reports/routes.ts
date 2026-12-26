// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { CompareCyclesQuery, CycleComparison } from './schemas.js';
import { compareCycles } from './service.js';

/** Rotas de `{ws}/reports` (BE-161). */
export const reportRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/reports/cycles',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Comparar ciclos',
        description:
          'Receitas, despesas e gastos por categoria de vários ciclos, para ver a evolução e a ' +
          'média. Conta os lançamentos de cada ciclo, pagos ou não; saldos e faturas que vieram de ' +
          'outro ciclo, reservas e orçamentos ficam fora. Use `from` e `to` (até 24 meses, inclusive ' +
          'ciclos planejados) ou `last` (padrão 6, só os já começados). A média não conta ciclos ' +
          'planejados.',
        tags: ['reports'],
        params: WsParams,
        querystring: CompareCyclesQuery,
        response: { 200: CycleComparison, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => compareCycles(tx, ws.id, req.query)),
  );

  done();
};
