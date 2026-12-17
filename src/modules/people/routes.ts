// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  CreatePersonBody,
  ListPeopleQuery,
  Person,
  PersonList,
  UpdatePersonBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/people` (BE-023 a BE-025). */
export const peopleRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/people',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar pessoas',
        description:
          'Pessoas do workspace, incluindo "eu" (sempre a primeira), com o saldo total de cada ' +
          'uma em todos os ciclos (`balance_cents`). As demais vêm em ordem alfabética. ' +
          'Arquivadas ficam de fora, a menos que `include_archived=true`.',
        tags: ['people'],
        params: WsParams,
        querystring: ListPeopleQuery,
        response: {
          200: PersonList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listPeople(tx, ws.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/people',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Cadastrar pessoa',
        description:
          'Cadastra alguém com quem o dinheiro é dividido (parceira, mãe, pai, amigo). O nome é ' +
          'único entre as pessoas não arquivadas, sem diferenciar maiúsculas (`409 DUPLICATE_NAME`). ' +
          '`is_self` não é aceito: "eu" só é criada no cadastro. Devolve `201` com o cabeçalho ' +
          '`Location`.',
        tags: ['people'],
        params: WsParams,
        body: CreatePersonBody,
        response: {
          201: Person,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      const person = await withWorkspace(req, ({ tx, ws }) =>
        service.createPerson(tx, ws.id, req.body),
      );
      return created(reply, `/v1/workspaces/${req.params.workspaceId}/people/${person.id}`, person);
    },
  );

  app.patch(
    '/v1/workspaces/:workspaceId/people/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar pessoa',
        description:
          'Renomeia a pessoa, edita as notas (`null` apaga) ou a desarquiva (`"archived": false`). ' +
          'Só os campos enviados mudam; `{}` devolve a pessoa como está. Renomear "eu" é ' +
          'permitido. Nome repetido entre as ativas, ao renomear ou ao desarquivar, dá ' +
          '`409 DUPLICATE_NAME`. Arquivar é pelo `DELETE` (`archived: true` dá `400`).',
        tags: ['people'],
        params: WsIdParams,
        body: UpdatePersonBody,
        response: {
          200: Person,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.updatePerson(tx, ws.id, req.params.id, req.body)),
  );

  done();
};
