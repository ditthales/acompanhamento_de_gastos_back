// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  CycleDetail,
  CycleList,
  CycleSuggestion,
  ListCyclesQuery,
  SuggestCycleQuery,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/cycles` (BE-050 em diante). */
export const cycleRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/cycles',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar ciclos',
        description:
          'Ciclos do workspace (as abas mensais), do mais novo para o mais antigo ' +
          '(`reference_month` decrescente). Filtros: `status` (aceita vários), `from` e `to` ' +
          '(mês de referência, dia 1, inclusive) e `limit` (padrão 24, máximo 120). Não há ' +
          'cursor: para ver ciclos mais antigos, peça de novo com `to` = mês anterior ao último ' +
          'recebido.',
        tags: ['cycles'],
        params: WsParams,
        querystring: ListCyclesQuery,
        response: {
          200: CycleList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listCycles(tx, ws.id, req.query)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/suggest',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Sugerir ciclo de um lançamento',
        description:
          'Diz em qual ciclo cai um lançamento, pela data e pela conta, para o formulário ' +
          'pré-selecionar (o usuário pode trocar). O ciclo base é o que contém `date`. Se a conta ' +
          'é cartão de crédito e `date` é depois do fechamento da fatura no ciclo base, a compra ' +
          'vai para o ciclo seguinte (`after_card_closing`). Se o ciclo calculado não existe, ' +
          '`cycle` é `null` e `reference_month` diz o mês esperado, para o frontend oferecer ' +
          '"criar ciclo". Sem ciclo que contenha a data (`no_cycle_for_date`), `reference_month` ' +
          'é uma aproximação: o dia 1 do mês da data. Conta de outro workspace dá ' +
          '`422 INVALID_REFERENCE`.',
        tags: ['cycles'],
        params: WsParams,
        querystring: SuggestCycleQuery,
        response: {
          200: CycleSuggestion,
          ...errorResponses(400, 401, 404, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.suggestCycle(tx, ws.id, req.query.date, req.query.account_id),
      ),
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Ver ciclo',
        description:
          'O ciclo, com `previous_id` e `next_id`: os ciclos anterior e seguinte pelo ' +
          '`reference_month`, para navegar entre os meses (`null` nas pontas). Ciclo que não ' +
          'existe no workspace dá `404 NOT_FOUND`.',
        tags: ['cycles'],
        params: WsIdParams,
        response: {
          200: CycleDetail,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getCycle(tx, ws.id, req.params.id)),
  );

  done();
};
