// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses } from '../../lib/schemas.js';
import { ListPrepaidMovementsQuery } from '../prepaid/schemas.js';
import { getSharedCards, getSharedMovements } from './prepaid.js';
import {
  DebtDetail,
  DebtList,
  DebtParams,
  DebtQuery,
  SharedCardParams,
  SharedPrepaidCardList,
  SharedPrepaidMovementList,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/debts` (BE-183): fora de `{ws}`, porque quem chama não é membro do espaço. */
export const debtRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/debts',
    {
      schema: {
        summary: 'O que eu devo',
        description:
          'Uma linha por espaço em que você aceitou um convite ligado a uma pessoa do cadastro. ' +
          'Espaço arquivado fica de fora. Sem nenhum, lista vazia.',
        tags: ['debts'],
        response: { 200: DebtList, ...errorResponses(401, 429) },
      },
    },
    (req) => withUserTx(req.user.id, service.getDebts, { readOnly: true }),
  );

  app.get(
    '/v1/debts/:personId',
    {
      schema: {
        summary: 'O que eu devo a uma pessoa',
        description:
          'Os mesmos saldos do extrato do dono, vistos por você, ciclo a ciclo. Com `cycle_id`, o que ' +
          'os compõe: data, descrição e só a sua parte. O valor total das compras, a parte dos ' +
          'outros, contas, categorias, notas e o combinado nunca aparecem. Perdeu o acesso, ou o ' +
          'ciclo não tem nada seu: `404`.',
        tags: ['debts'],
        params: DebtParams,
        querystring: DebtQuery,
        response: { 200: DebtDetail, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) =>
      withUserTx(
        req.user.id,
        (tx) => service.getDebt(tx, req.params.personId, req.query.cycle_id),
        { readOnly: true },
      ),
  );

  app.get(
    '/v1/debts/:personId/prepaid-cards',
    {
      schema: {
        summary: 'Cartões pré-pagos compartilhados comigo',
        description:
          'Os cartões que o dono do espaço escolheu mostrar a você, com o saldo de hoje e a próxima ' +
          'recarga. Não fazem parte da dívida. Nenhum: lista vazia. Perdeu o acesso ao cadastro: `404`.',
        tags: ['debts'],
        params: DebtParams,
        response: { 200: SharedPrepaidCardList, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) =>
      withUserTx(req.user.id, (tx) => getSharedCards(tx, req.params.personId), { readOnly: true }),
  );

  app.get(
    '/v1/debts/:personId/prepaid-cards/:cardId/movements',
    {
      schema: {
        summary: 'Movimentos de um cartão compartilhado comigo',
        description:
          'Gastos, recargas e ajustes, do mais recente para o mais antigo, se o dono os mostra ' +
          '(`show_movements`). Senão, ou sem acesso ao cartão, `404`. Paginado por `cursor`.',
        tags: ['debts'],
        params: SharedCardParams,
        querystring: ListPrepaidMovementsQuery,
        response: { 200: SharedPrepaidMovementList, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) =>
      withUserTx(
        req.user.id,
        (tx) => getSharedMovements(tx, req.params.personId, req.params.cardId, req.query),
        { readOnly: true },
      ),
  );

  done();
};
