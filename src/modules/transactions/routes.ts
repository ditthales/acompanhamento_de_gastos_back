// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { ListTransactionsQuery, TransactionList } from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/transactions` (BE-070 a BE-077). */
export const transactionRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/transactions',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar lançamentos',
        description:
          'Lançamentos com filtros: a tela de lançamentos e os "blocos por cartão" da aba ' +
          'mensal. Excluídos nunca aparecem. Ordem: `occurred_on`, `created_at` e `id`, do mais ' +
          'novo para o mais antigo. Paginado por `cursor` (o `next_cursor` da página anterior; ' +
          'malformado dá `400`). `totals` soma o filtro inteiro, não só a página, no geral e por ' +
          'conta (`account_id: null` = sem conta); os totais de um cartão num ciclo batem com a ' +
          'fatura. `account_id` e `category_id` aceitam vários valores e `none`; categoria-pai ' +
          'inclui as subcategorias. `q` busca na descrição sem diferenciar maiúsculas nem acentos.',
        tags: ['transactions'],
        params: WsParams,
        querystring: ListTransactionsQuery,
        response: {
          200: TransactionList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listTransactions(tx, ws.id, req.query)),
  );

  done();
};
