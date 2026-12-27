// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses } from '../../lib/schemas.js';
import { DebtDetail, DebtList, DebtParams, DebtQuery } from './schemas.js';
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

  done();
};
