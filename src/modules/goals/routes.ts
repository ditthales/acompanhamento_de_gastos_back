// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { CreateGoalBody, Goal, GoalList, ListGoalsQuery, UpdateGoalBody } from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/goals` (BE-124). */
export const goalRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/goals',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar reservas',
        description:
          'As reservas do workspace, por nome, com saldo, quanto falta e a previsão. Arquivadas ' +
          'ficam de fora, a menos que `include_archived=true`.',
        tags: ['goals'],
        params: WsParams,
        querystring: ListGoalsQuery,
        response: { 200: GoalList, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listGoals(tx, ws.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/goals',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Criar reserva',
        description:
          'Cria uma reserva com alvo, saldo inicial e aporte mensal. Por padrão ' +
          '(`apply_to_open_cycles`), o aporte já entra no checklist dos ciclos não fechados, sem ' +
          'passar do que falta para o alvo. Nome repetido entre as ativas dá ' +
          '`409 DUPLICATE_NAME`. Devolve `201` com o cabeçalho `Location`.',
        tags: ['goals'],
        params: WsParams,
        body: CreateGoalBody,
        response: { 201: Goal, ...errorResponses(400, 401, 403, 404, 409, 429) },
      },
    },
    async (req, reply) => {
      const goal = await withWorkspace(req, ({ tx, ws }) =>
        service.createGoal(tx, ws.id, req.body),
      );
      return created(reply, `/v1/workspaces/${req.params.workspaceId}/goals/${goal.id}`, goal);
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/goals/:id',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Ver reserva',
        description: 'Uma reserva, arquivada ou não, com saldo e previsão.',
        tags: ['goals'],
        params: WsIdParams,
        response: { 200: Goal, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getGoal(tx, ws.id, req.params.id)),
  );

  app.patch(
    '/v1/workspaces/:workspaceId/goals/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar reserva',
        description:
          'Edita a reserva ou a restaura (`"archived": false`). Só os campos enviados mudam. Se o ' +
          'alvo, o saldo inicial ou o aporte mudou, ou se ela foi restaurada, o planejado dos ' +
          'ciclos não fechados é recalculado, a menos que `apply_to_open_cycles` seja `false`. O ' +
          'planejado nunca fica menor que o já aportado no ciclo, e ciclos fechados não mudam. ' +
          'Nome repetido entre as ativas, ao trocar ou ao restaurar, dá `409 DUPLICATE_NAME`. ' +
          'Saldo inicial que deixaria o saldo negativo dá `422 insufficient_goal_balance`, com o ' +
          'saldo atual em `balance_cents`.',
        tags: ['goals'],
        params: WsIdParams,
        body: UpdateGoalBody,
        response: { 200: Goal, ...errorResponses(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.updateGoal(tx, ws.id, req.params.id, req.body)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/goals/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Arquivar reserva',
        description:
          'Arquiva a reserva: ela some da lista e dos próximos ciclos, e o que ainda faltava ' +
          'aportar sai dos ciclos não fechados. Os movimentos ficam. Devolve `204`, também se já ' +
          'estava arquivada. Restaurar é pelo `PATCH` (`"archived": false`).',
        tags: ['goals'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Reserva arquivada.'),
          ...errorResponses(400, 401, 403, 404, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.archiveGoal(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
