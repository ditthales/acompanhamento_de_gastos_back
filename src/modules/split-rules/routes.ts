// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { ListSplitRulesQuery, SplitRuleList } from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/split-rules` (BE-040 a BE-045). */
export const splitRuleRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/split-rules',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar regras de divisão',
        description:
          'Regras de divisão do workspace, por nome sem diferenciar maiúsculas, cada uma com os ' +
          'participantes ("eu" primeiro) e a proporção (`ratio`) de cada um, calculada por ' +
          '`split_rule_ratios` e arredondada a 6 casas (só leitura). Alimenta o seletor "como ' +
          'dividir" do lançamento. Arquivadas ficam de fora, a menos que `include_archived=true`.',
        tags: ['split-rules'],
        params: WsParams,
        querystring: ListSplitRulesQuery,
        response: {
          200: SplitRuleList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listSplitRules(tx, ws.id, req.query)),
  );

  done();
};
