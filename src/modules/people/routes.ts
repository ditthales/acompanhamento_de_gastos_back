// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  ArchivePersonPreview,
  ArchivePersonQuery,
  CreatePersonBody,
  ListPeopleQuery,
  Person,
  PersonBalances,
  PersonBalancesQuery,
  PersonList,
  UpdatePersonBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/people` (BE-023 a BE-026). */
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

  app.get(
    '/v1/workspaces/:workspaceId/people/:id/balances',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Extrato da pessoa',
        description:
          'Ciclo a ciclo, quanto a pessoa devia (soma das partes dela nos lançamentos), quanto ' +
          'acertou, o que eu devo a ela, o que veio de antes ou passou para frente e o saldo, do ' +
          'ciclo mais recente para o mais antigo. Ciclos com saldo 0 só com ' +
          '`include_zero=true`, a menos que tenham transferência ou previsão. `total_balance_cents` soma os saldos de todos os ciclos (o ' +
          'que ela deve no total, inclusive de meses passados). Com `cycle_id`, `detail` traz as ' +
          'partes, o que ela pagou, os acertos e as transferências daquele ciclo. Vale para pessoa arquivada. Pessoa ou ciclo que ' +
          'não existem: `404`.',
        tags: ['settlements'],
        params: WsIdParams,
        querystring: PersonBalancesQuery,
        response: {
          200: PersonBalances,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.personBalances(tx, ws.id, req.params.id, req.query),
      ),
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

  app.delete(
    '/v1/workspaces/:workspaceId/people/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Arquivar pessoa',
        description:
          'Arquiva a pessoa: ela some das listas e dos seletores, mas o histórico (partes e ' +
          'acertos antigos) continua. Devolve `204`; arquivar de novo também dá `204`. "Eu" não ' +
          'pode ser arquivada (`422 BUSINESS_RULE`, `issue: "self_person"`), nem quem participa ' +
          'de uma regra de divisão ativa (`422`, `issue: "used_in_split_rule"`, com ' +
          '`split_rule_ids`). Saldo em aberto não impede: com `dry_run=true` a rota não arquiva ' +
          'e devolve `200` com `open_balance_cents` e as regras, para o frontend confirmar antes. ' +
          'Desarquivar é pelo `PATCH` (`"archived": false`).',
        tags: ['people'],
        params: WsIdParams,
        querystring: ArchivePersonQuery,
        response: {
          200: ArchivePersonPreview,
          204: z.null().describe('Pessoa arquivada.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const preview = await withWorkspace(req, ({ tx, ws }) =>
        service.archivePerson(tx, ws.id, req.params.id, req.query.dry_run),
      );
      if (preview) return reply.code(200).send(preview);
      return reply.code(204).send(null);
    },
  );

  done();
};
