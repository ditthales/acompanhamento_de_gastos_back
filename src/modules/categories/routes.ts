// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { CategoryList, ListCategoriesQuery } from './schemas.js';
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

  done();
};
