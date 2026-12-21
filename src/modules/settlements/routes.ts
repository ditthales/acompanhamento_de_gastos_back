// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  CreateSettlementBody,
  CreateSettlementResult,
  ListSettlementsQuery,
  SettlementList,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/settlements` (BE-100 a BE-102). */
export const settlementRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/settlements',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar acertos',
        description:
          'Histórico de acertos com pessoas (cada Pix recebido, cada pagamento feito), do mais ' +
          'recente para o mais antigo (`settled_on`, depois `created_at`). Filtros `person_id` e ' +
          '`cycle_id`. Paginado por `cursor` (o `next_cursor` da página anterior; `null` na ' +
          'última); cursor inválido dá `400`.',
        tags: ['settlements'],
        params: WsParams,
        querystring: ListSettlementsQuery,
        response: {
          200: SettlementList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listSettlements(tx, ws.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/settlements',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Registrar acerto',
        description:
          'Registra que uma pessoa me pagou (valor positivo) ou que eu paguei a ela (negativo), ' +
          'num ciclo (pode ser um anterior ao atual). Mande `amount_cents` ou ' +
          '`settle_balance: true` (usa o saldo atual da pessoa no ciclo: o "marcar recebido" do ' +
          'checklist); os dois juntos, ou nenhum, dão `400`. `settled_on` padrão é hoje no fuso ' +
          'do usuário. Acerto maior que o saldo é permitido e deixa `balance_after_cents` ' +
          'negativo (crédito da pessoa). Ciclo fechado dá `409 CYCLE_CLOSED`; pessoa, ciclo ou ' +
          'conta inexistente, `422 INVALID_REFERENCE`. Erros de negócio em ' +
          '`422 BUSINESS_RULE`: `self_person`, `person_archived`, `archived_reference` (conta), ' +
          '`nothing_to_settle`.',
        tags: ['settlements'],
        params: WsParams,
        body: CreateSettlementBody,
        response: {
          201: CreateSettlementResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const result = await withWorkspace(req, ({ tx, ws }) =>
        service.createSettlement(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/settlements/${result.settlement.id}`,
        result,
      );
    },
  );

  app.delete(
    '/v1/workspaces/:workspaceId/settlements/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Apagar acerto',
        description:
          'Apaga de vez um acerto lançado errado (acertos não têm exclusão suave): o saldo da ' +
          'pessoa no ciclo volta ao que era. Devolve `204`. Ciclo fechado dá `409 CYCLE_CLOSED`; ' +
          'acerto que não existe, `404`.',
        tags: ['settlements'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Acerto apagado.'),
          ...errorResponses(401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.deleteSettlement(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
