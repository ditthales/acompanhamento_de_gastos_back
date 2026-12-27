// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import * as movements from './movements.js';
import {
  CreatePrepaidCardBody,
  CreatePrepaidMovementBody,
  ListPrepaidCardsQuery,
  ListPrepaidMovementsQuery,
  PrepaidCard,
  PrepaidCardList,
  PrepaidMovementList,
  PrepaidMovementResult,
  PutPrepaidBalanceBody,
  UpdatePrepaidCardBody,
  UpdatePrepaidMovementBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/prepaid-cards` e `{ws}/prepaid-movements` (BE-204). */
export const prepaidRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/prepaid-cards',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar cartões pré-pagos',
        description:
          'Os cartões pré-pagos do espaço (vale-alimentação, vale-refeição), por nome, com o saldo ' +
          'de hoje e a próxima recarga. É só acompanhamento: nada daqui entra nos números do ciclo. ' +
          'Arquivados ficam de fora, a menos que `include_archived=true`.',
        tags: ['prepaid'],
        params: WsParams,
        querystring: ListPrepaidCardsQuery,
        response: { 200: PrepaidCardList, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listCards(tx, ws.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/prepaid-cards',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Criar cartão pré-pago',
        description:
          'Cria um cartão com o saldo de hoje. `topup_cents` e `topup_day` vão juntos: com eles, o ' +
          'cartão mostra a próxima recarga e quanto dá por dia. A recarga não entra sozinha: ' +
          'registre-a quando cair. Nome repetido entre os ativos dá `409 DUPLICATE_NAME`. Devolve ' +
          '`201` com o cabeçalho `Location`.',
        tags: ['prepaid'],
        params: WsParams,
        body: CreatePrepaidCardBody,
        response: { 201: PrepaidCard, ...errorResponses(400, 401, 403, 404, 409, 429) },
      },
    },
    async (req, reply) => {
      const card = await withWorkspace(req, ({ tx, ws }) =>
        service.createCard(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/prepaid-cards/${card.id}`,
        card,
      );
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/prepaid-cards/:id',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Ver cartão pré-pago',
        description: 'Um cartão, arquivado ou não, com o saldo de hoje.',
        tags: ['prepaid'],
        params: WsIdParams,
        response: { 200: PrepaidCard, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getCard(tx, ws.id, req.params.id)),
  );

  app.patch(
    '/v1/workspaces/:workspaceId/prepaid-cards/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar cartão pré-pago',
        description:
          'Edita o cartão ou o restaura (`"archived": false`). Só os campos enviados mudam. O saldo ' +
          'não se edita aqui: use `PUT …/balance`. Valor e dia da recarga precisam terminar os dois ' +
          'preenchidos ou os dois `null`: senão, `422 incomplete_topup`. Nome repetido entre os ' +
          'ativos, ao trocar ou ao restaurar, dá `409 DUPLICATE_NAME`.',
        tags: ['prepaid'],
        params: WsIdParams,
        body: UpdatePrepaidCardBody,
        response: { 200: PrepaidCard, ...errorResponses(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.updateCard(tx, ws.id, req.params.id, req.body)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/prepaid-cards/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Arquivar cartão pré-pago',
        description:
          'Arquiva o cartão: ele some da lista e não aceita mais movimentos, que ficam guardados. ' +
          'Devolve `204`, também se já estava arquivado. Restaurar é pelo `PATCH` ' +
          '(`"archived": false`).',
        tags: ['prepaid'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Cartão arquivado.'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.archiveCard(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/prepaid-cards/:id/movements',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar movimentos do cartão pré-pago',
        description:
          'Gastos, recargas, ajustes e o saldo de abertura, do mais recente para o mais antigo ' +
          '(`occurred_on`, depois `created_at`). Paginado por `cursor` (o `next_cursor` da página ' +
          'anterior; `null` na última); cursor inválido dá `400`.',
        tags: ['prepaid'],
        params: WsIdParams,
        querystring: ListPrepaidMovementsQuery,
        response: { 200: PrepaidMovementList, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        movements.listMovements(tx, ws.id, req.params.id, req.query),
      ),
  );

  app.post(
    '/v1/workspaces/:workspaceId/prepaid-cards/:id/movements',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Registrar gasto ou recarga',
        description:
          'Registra um gasto (`spend`) ou uma recarga (`topup`), com valor sempre positivo, e ' +
          'devolve também o cartão com o saldo novo. O saldo pode ficar negativo. `occurred_on` ' +
          'padrão é hoje no fuso do usuário; data futura dá `422 future_date`. Cartão arquivado dá ' +
          '`422 archived_reference`.',
        tags: ['prepaid'],
        params: WsIdParams,
        body: CreatePrepaidMovementBody,
        response: {
          201: PrepaidMovementResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const result = await withWorkspace(req, ({ tx, ws }) =>
        movements.createMovement(tx, ws.id, req.params.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/prepaid-movements/${result.movement.id}`,
        result,
      );
    },
  );

  app.put(
    '/v1/workspaces/:workspaceId/prepaid-cards/:id/balance',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Conferir o saldo',
        description:
          'Informa o saldo que o cartão mostra agora. A diferença para o calculado vira um ' +
          '`adjustment` com a data de hoje, mesmo que seja 0: a conferência fica registrada em ' +
          '`last_checked_on` e dispensa uma recarga atrasada, que o valor informado já inclui. ' +
          'Cartão arquivado dá `422 archived_reference`.',
        tags: ['prepaid'],
        params: WsIdParams,
        body: PutPrepaidBalanceBody,
        response: {
          200: PrepaidMovementResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        movements.checkBalance(tx, ws.id, req.params.id, req.body.balance_cents),
      ),
  );

  app.patch(
    '/v1/workspaces/:workspaceId/prepaid-movements/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar gasto ou recarga',
        description:
          'Corrige valor, data ou descrição de um gasto ou de uma recarga, e devolve também o cartão ' +
          'com o saldo novo. O tipo não muda. O saldo de abertura dá `422 opening_movement` e o ' +
          'ajuste, `422 adjustment_movement`: confira o saldo de novo. Também `422 future_date` e ' +
          '`422 archived_reference`.',
        tags: ['prepaid'],
        params: WsIdParams,
        body: UpdatePrepaidMovementBody,
        response: {
          200: PrepaidMovementResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        movements.updateMovement(tx, ws.id, req.params.id, req.body),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/prepaid-movements/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Apagar movimento do cartão pré-pago',
        description:
          'Apaga de vez um gasto, uma recarga ou um ajuste, e devolve o cartão com o saldo novo. O ' +
          'saldo de abertura não sai (`422 opening_movement`). Cartão arquivado dá ' +
          '`422 archived_reference`.',
        tags: ['prepaid'],
        params: WsIdParams,
        response: { 200: PrepaidCard, ...errorResponses(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => movements.deleteMovement(tx, ws.id, req.params.id)),
  );

  done();
};
