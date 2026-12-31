// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  Budget,
  budgetCategoryId,
  BudgetList,
  BudgetParams,
  BudgetScopeQuery,
  CycleBudgetParams,
  CycleBudgets,
  PutBudgetBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/budgets` (BE-121) e `{ws}/cycles/{id}/budgets` (BE-122, BE-167). */
export const budgetRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/budgets',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar orçamentos',
        description:
          'Limites de gasto por categoria e o do orçamento geral. Sem parâmetro, os limites padrão, que valem em todos os ' +
          'ciclos. Com `cycle_id`, só os limites próprios daquele ciclo, que vencem o padrão nele; ' +
          'lista vazia se não há nenhum.',
        tags: ['budgets'],
        params: WsParams,
        querystring: BudgetScopeQuery,
        response: {
          200: BudgetList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listBudgets(tx, ws.id, req.query)),
  );

  app.put(
    '/v1/workspaces/:workspaceId/budgets/:categoryId',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Definir o orçamento de uma categoria ou o geral',
        description:
          'Cria ou troca o limite de gasto da categoria: o padrão ou, com `cycle_id`, o de um ' +
          'ciclo só. O limite da categoria principal conta também as subcategorias; o da ' +
          'subcategoria conta só ela. Com `general` no lugar do id, é o orçamento geral: conta a ' +
          'minha parte das despesas do ciclo que não são de recorrente nem parcela e cuja categoria, ' +
          'ou a principal dela, não tem limite no ciclo. Não bloqueia lançamento. Nas despesas do ciclo conta ' +
          'o maior entre o limite e o gasto, até o orçamento ser fechado nele. Mudar o padrão não altera ciclos já fechados: ao fechar, o ciclo ' +
          'guarda os limites que valiam. Categoria só de receita dá `422 category_scope_mismatch`; ' +
          'arquivada, `422 archived_reference`; ciclo que não existe, `422 INVALID_REFERENCE`; ' +
          'ciclo fechado, `409 CYCLE_CLOSED`.',
        tags: ['budgets'],
        params: BudgetParams,
        body: PutBudgetBody,
        response: {
          200: Budget,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.putBudget(tx, ws.id, budgetCategoryId(req.params.categoryId), req.body),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/budgets/:categoryId',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Remover o orçamento de uma categoria ou o geral',
        description:
          'Remove o limite padrão ou, com `cycle_id`, o daquele ciclo, que volta a usar o padrão. ' +
          '`204` mesmo se não havia limite. Ciclo que não existe dá `422 INVALID_REFERENCE`; ' +
          'fechado, `409 CYCLE_CLOSED`.',
        tags: ['budgets'],
        params: BudgetParams,
        querystring: BudgetScopeQuery,
        response: {
          204: z.null().describe('Limite removido.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) =>
        service.deleteBudget(tx, ws.id, budgetCategoryId(req.params.categoryId), req.query),
      );
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id/budgets',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Orçamentos do ciclo',
        description:
          'Para cada categoria com limite e para o orçamento geral (`category_id: null`), quanto foi ' +
          'gasto no ciclo e quanto resta. O gasto é a ' +
          '**minha parte**, a mesma de `category-totals?share=mine`; o limite da categoria ' +
          'principal soma as subcategorias. Pai e filha podem ter limite ao mesmo tempo, e aí só ' +
          'o pai entra em `totals`. O geral não repete gasto de outro orçamento. Sem limites, `items` vem vazio e os totais, 0. Ciclo fechado ' +
          'só mostra os limites guardados nele ao fechar: limite padrão criado depois não entra. ' +
          'O que falta gastar de cada um (`reserved_cents`) entra nas despesas do ciclo, até o ' +
          'orçamento ser fechado. Ciclo que não existe no workspace dá `404 NOT_FOUND`.',
        tags: ['budgets'],
        params: WsIdParams,
        response: {
          200: CycleBudgets,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getCycleBudgets(tx, ws.id, req.params.id)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/cycles/:id/budgets/:categoryId/close',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Fechar um orçamento no ciclo',
        description:
          'A partir daqui só o gasto real do orçamento entra nas despesas deste ciclo, e o que ' +
          'sobrou do limite deixa de ser reservado. Os outros ciclos não mudam. Já fechado: nada ' +
          'muda. Devolve os orçamentos do ciclo. Ciclo que não existe ou categoria sem limite ' +
          'nele dá `404 NOT_FOUND`; ciclo fechado, `409 CYCLE_CLOSED`.',
        tags: ['budgets'],
        params: CycleBudgetParams,
        response: {
          200: CycleBudgets,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.setBudgetClosed(
          tx,
          ws.id,
          req.params.id,
          budgetCategoryId(req.params.categoryId),
          true,
        ),
      ),
  );

  app.post(
    '/v1/workspaces/:workspaceId/cycles/:id/budgets/:categoryId/reopen',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Reabrir um orçamento no ciclo',
        description:
          'Desfaz o fechamento: volta a valer o maior entre o limite e o gasto. Já aberto: nada ' +
          'muda. Devolve os orçamentos do ciclo. Erros iguais aos de fechar.',
        tags: ['budgets'],
        params: CycleBudgetParams,
        response: {
          200: CycleBudgets,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.setBudgetClosed(
          tx,
          ws.id,
          req.params.id,
          budgetCategoryId(req.params.categoryId),
          false,
        ),
      ),
  );

  done();
};
