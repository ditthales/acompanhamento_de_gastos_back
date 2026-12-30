// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { getCycleGoals } from './cycle-goals.js';
import { createMovement, deleteMovement, listMovements, setBalance } from './movements.js';
import { putGoalPlan } from './plan.js';
import {
  CreateGoalBody,
  CreateGoalMovementBody,
  CreateGoalMovementResult,
  CycleGoals,
  Goal,
  GoalList,
  GoalMovementList,
  GoalPlan,
  GoalPlanParams,
  ListGoalMovementsQuery,
  ListGoalsQuery,
  PutGoalBalanceBody,
  PutGoalPlanBody,
  UpdateGoalBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/goals` (BE-124) dos aportes e retiradas (BE-125), do planejado (BE-126) e do saldo (BE-215). */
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
          'Cria uma reserva com saldo inicial, aporte mensal e, se houver, um alvo. Por padrão ' +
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
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.archiveGoal(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/goals/:id/movements',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar aportes, retiradas e ajustes',
        description:
          'O histórico da reserva, do mais recente para o mais antigo (`occurred_on`, depois ' +
          '`created_at`). Paginado por `cursor` (o `next_cursor` da página anterior; `null` na ' +
          'última); cursor inválido dá `400`.',
        tags: ['goals'],
        params: WsIdParams,
        querystring: ListGoalMovementsQuery,
        response: { 200: GoalMovementList, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => listMovements(tx, ws.id, req.params.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/goals/:id/movements',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Aportar ou retirar',
        description:
          'Registra um aporte (`amount_cents` positivo) ou uma retirada (negativo). Com ' +
          '`fulfill_plan: true`, no lugar do valor, aporta o que falta do planejado no ciclo: é ' +
          'a caixa do checklist. Os dois juntos, ou nenhum, dão `400`. `occurred_on` padrão é ' +
          'hoje no fuso do usuário, e `cycle_id`, o ciclo que contém a data. Ciclo fechado dá ' +
          '`409 CYCLE_CLOSED`; inexistente, `422 INVALID_REFERENCE`. Erros de negócio em ' +
          '`422 BUSINESS_RULE`: `insufficient_goal_balance` (retirada maior que o saldo, que vem ' +
          'em `balance_cents`), `nothing_to_contribute`, `no_cycle_for_date` e ' +
          '`archived_reference` (reserva arquivada).',
        tags: ['goals'],
        params: WsIdParams,
        body: CreateGoalMovementBody,
        response: {
          201: CreateGoalMovementResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const result = await withWorkspace(req, ({ tx, ws }) =>
        createMovement(tx, ws.id, req.params.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/goal-movements/${result.movement.id}`,
        result,
      );
    },
  );

  app.put(
    '/v1/workspaces/:workspaceId/goals/:id/balance',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Ajustar o saldo',
        description:
          'Informa quanto há na reserva agora, por exemplo depois de um rendimento. A diferença para ' +
          'o saldo calculado vira um movimento `adjustment` com a data de hoje. Ele não pertence a ' +
          'nenhum ciclo: não muda o checklist, o resumo nem o aporte do mês. Sem diferença, nada é ' +
          'gravado. Reserva arquivada dá `422 archived_reference`.',
        tags: ['goals'],
        params: WsIdParams,
        body: PutGoalBalanceBody,
        response: { 200: Goal, ...errorResponses(400, 401, 403, 404, 409, 422, 429) },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        setBalance(tx, ws.id, req.params.id, req.body.balance_cents),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/goal-movements/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Apagar aporte, retirada ou ajuste',
        description:
          'Apaga de vez um movimento lançado errado, também de reserva arquivada; o saldo volta ' +
          'ao que era. Apagar o que deixaria o saldo negativo dá ' +
          '`422 insufficient_goal_balance`, com o saldo em `balance_cents`. Ciclo fechado dá ' +
          '`409 CYCLE_CLOSED`; o ajuste não tem ciclo e pode sempre ser apagado.',
        tags: ['goals'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Movimento apagado.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => deleteMovement(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id/goals',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Reservas do ciclo',
        description:
          'As reservas do ponto de vista de um ciclo: saldo no começo, aportes, retiradas e ajustes ' +
          'com cada movimento, e saldo no fim. O aporte conta pelo ciclo a que pertence; o ajuste, ' +
          'que não tem ciclo, pela data. Num ciclo não fechado, `expected_closing_cents` soma o que ' +
          'ainda falta aportar. Ciclo que não existe no workspace dá `404 NOT_FOUND`.',
        tags: ['goals'],
        params: WsIdParams,
        response: { 200: CycleGoals, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => getCycleGoals(tx, ws.id, req.params.id)),
  );

  app.put(
    '/v1/workspaces/:workspaceId/cycles/:id/goals/:goalId/plan',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Mudar o aporte de um ciclo',
        description:
          'Muda quanto se planeja aportar na reserva só neste ciclo; os outros ciclos e o aporte ' +
          'mensal ficam como estão. 0 vale ("este mês não vou guardar") e tira o item do ' +
          'checklist. Mudar depois o alvo, o saldo inicial ou o aporte mensal da reserva ' +
          'recalcula os ciclos não fechados e troca este valor. Ciclo ou reserva inexistente dá ' +
          '`404`; ciclo fechado, `409 CYCLE_CLOSED`; reserva arquivada, `422 archived_reference`.',
        tags: ['goals'],
        params: GoalPlanParams,
        body: PutGoalPlanBody,
        response: {
          200: GoalPlan,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        putGoalPlan(tx, ws.id, req.params.id, req.params.goalId, req.body),
      ),
  );

  done();
};
