// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  Category,
  CategoryList,
  CreateCategoryBody,
  ListCategoriesQuery,
  UpdateCategoryBody,
} from './schemas.js';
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

  app.patch(
    '/v1/workspaces/:workspaceId/categories/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar categoria',
        description:
          'Edita uma categoria: renomeia, troca código, cor, ordem ou escopo, move para baixo de ' +
          'outra (`parent_id`) ou para a raiz (`parent_id: null`), ou a desarquiva ' +
          '(`"archived": false`). Só os campos enviados mudam; `{}` devolve a categoria como ' +
          'está. Código repetido entre as ativas, ao trocar ou ao desarquivar, dá ' +
          '`409 DUPLICATE_CODE`. O novo pai precisa existir no workspace ' +
          '(`422 INVALID_REFERENCE`), estar ativo (`422 BUSINESS_RULE`, ' +
          '`issue: "archived_reference"`) e ser raiz; a própria categoria, um pai que é ' +
          'subcategoria ou uma categoria que tem subcategorias dão `422 BUSINESS_RULE` ' +
          '(`issue: "max_depth"`). Trocar `scope` para `income` com despesas na categoria, ou ' +
          'para `expense` com receitas, dá `422 BUSINESS_RULE` (`issue: "scope_in_use"`); ' +
          '`both` sempre pode. Desarquivar uma subcategoria cujo pai está arquivado dá ' +
          '`422 archived_reference`. Arquivar é pelo `DELETE` (`archived: true` dá `400`).',
        tags: ['categories'],
        params: WsIdParams,
        body: UpdateCategoryBody,
        response: {
          200: Category,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.updateCategory(tx, ws.id, req.params.id, req.body),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/categories/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Arquivar categoria',
        description:
          'Arquiva a categoria: ela some das listas e dos seletores, mas os lançamentos antigos ' +
          'continuam apontando para ela, e os gráficos de ciclos antigos ainda a mostram. ' +
          'Arquivar uma categoria-pai arquiva as subcategorias junto; arquivar uma subcategoria ' +
          'não mexe no pai. Parcelamentos e recorrentes ativos não impedem: as próximas parcelas ' +
          'continuam com a categoria (troque no plano, se quiser). O orçamento padrão dela e das ' +
          'subcategorias é apagado; os próprios de um ciclo ficam. Devolve `204`; arquivar de ' +
          'novo também dá `204`. Desarquivar é pelo `PATCH` (`"archived": false`).',
        tags: ['categories'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Categoria arquivada.'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.archiveCategory(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
