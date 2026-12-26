// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { AuditLog, ListAuditLogQuery } from './schemas.js';
import { listAuditLog } from './service.js';

/** Rota de `{ws}/audit-log` (BE-170). */
export const auditRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/audit-log',
    {
      config: { minRole: 'owner' },
      schema: {
        summary: 'Histórico de alterações',
        description:
          'Quem mudou o quê, quando e qual era o valor antes, do mais recente para o mais antigo. Cada ' +
          'evento junta tudo o que uma requisição mudou: fechar um ciclo é um evento, com as ' +
          'transferências dentro. Cobre lançamentos, partes, faturas, acertos, transferências entre ' +
          'ciclos, combinados, parcelamentos, recorrentes, ciclos, orçamentos e reservas; cadastros ' +
          'ficam de fora. Os campos têm os nomes das colunas do banco. Com `table`, `row_id`, `source` ' +
          'ou `user_id`, o evento traz só as alterações que passam no filtro. Só o owner pode ver, e ' +
          'ninguém altera nem apaga. Guarda 24 meses. Paginado por `cursor`; cursor inválido dá `400`.',
        tags: ['audit'],
        params: WsParams,
        querystring: ListAuditLogQuery,
        response: { 200: AuditLog, ...errorResponses(400, 401, 403, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => listAuditLog(tx, ws.id, req.query)),
  );

  done();
};
