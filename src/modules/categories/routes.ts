// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { Category, CategoryList, CreateCategoryBody, ListCategoriesQuery } from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/categories` (BE-035 a BE-038). */
export const categoryRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/categories',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar categorias',
        description:
          'Categorias e subcategorias do workspace numa lista plana, ordenada por `sort_order` e ' +
          'depois por nome, sem diferenciar maiúsculas. Subcategorias têm `parent_id`; o cliente ' +
          'monta a árvore. Subcategoria sem cor própria devolve a cor do pai. `scope` filtra por ' +
          'escopo e sempre inclui as `both`. Arquivadas ficam de fora, a menos que ' +
          '`include_archived=true`.',
        tags: ['categories'],
        params: WsParams,
        querystring: ListCategoriesQuery,
        response: {
          200: CategoryList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listCategories(tx, ws.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/categories',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Criar categoria',
        description:
          'Cria uma categoria ou subcategoria. `code` é opcional, gravado em maiúsculas e único ' +
          'entre as não arquivadas (`409 DUPLICATE_CODE`). `scope` padrão `expense`. Com ' +
          '`parent_id`, o pai precisa ser uma categoria ativa e **sem pai** do mesmo workspace: ' +
          'inexistente dá `422 INVALID_REFERENCE`, arquivada `422 BUSINESS_RULE` ' +
          '(`issue: "archived_reference"`) e subcategoria `422 BUSINESS_RULE` ' +
          '(`issue: "max_depth"`), pois o MVP tem só dois níveis. Subcategoria sem cor devolve a ' +
          'do pai. Devolve `201` com o cabeçalho `Location`.',
        tags: ['categories'],
        params: WsParams,
        body: CreateCategoryBody,
        response: {
          201: Category,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const category = await withWorkspace(req, ({ tx, ws }) =>
        service.createCategory(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/categories/${category.id}`,
        category,
      );
    },
  );

  done();
};
