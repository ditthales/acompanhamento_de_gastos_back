// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  CreateSplitRuleBody,
  ListSplitRulesQuery,
  PreviewSplitQuery,
  SplitRule,
  SplitRuleDetail,
  SplitRuleList,
  SplitPreview,
  UpdateSplitRuleBody,
  UpdatedSplitRule,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/split-rules` (BE-040 a BE-045). */
export const splitRuleRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/split-rules',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar regras de divisão',
        description:
          'Regras de divisão do workspace, por nome sem diferenciar maiúsculas, cada uma com os ' +
          'participantes ("eu" primeiro) e a proporção (`ratio`) de cada um, calculada por ' +
          '`split_rule_ratios` e arredondada a 6 casas (só leitura). Alimenta o seletor "como ' +
          'dividir" do lançamento. Arquivadas ficam de fora, a menos que `include_archived=true`.',
        tags: ['split-rules'],
        params: WsParams,
        querystring: ListSplitRulesQuery,
        response: {
          200: SplitRuleList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listSplitRules(tx, ws.id, req.query)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/split-rules/:id',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Detalhar regra de divisão',
        description:
          'Uma regra de divisão (arquivada também), com participantes e proporções, mais ' +
          '`usage`: quantos parcelamentos e recorrentes **ativos** a usam. Ativo é o mesmo ' +
          'critério do arquivamento de contas, a partir do mês atual (o do ciclo aberto, ou o mês ' +
          'corrente): parcelamento não cancelado com parcelas desse mês em diante, recorrente não ' +
          'arquivado sem fim ou com fim desse mês em diante. O frontend avisa antes de editar a ' +
          'regra. Inexistente ou de outro workspace dá `404 NOT_FOUND`.',
        tags: ['split-rules'],
        params: WsIdParams,
        response: {
          200: SplitRuleDetail,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getSplitRule(tx, ws.id, req.params.id)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/split-rules/:id/preview',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Pré-visualizar divisão',
        description:
          'Mostra como `amount_cents` seria dividido pela regra, com o mesmo cálculo usado ao ' +
          'gravar lançamentos, parcelas e recorrentes. A parte de cada pessoa que não é "eu" é ' +
          '`valor × proporção` arredondado "meio para longe do zero" (vale igual para estornos ' +
          'negativos); "eu" fica com o resto, então a soma sempre bate ao centavo. Se "eu" tem 0% ' +
          'ou o resto teria o sinal oposto ao do valor, "eu" fica com 0 e a diferença vai para as ' +
          'outras pessoas, 1 centavo de cada, da maior parte para a menor. Lista todas ' +
          'as pessoas da regra, inclusive as de parte 0. `amount_cents` ausente, 0 ou não inteiro ' +
          'dá `400`; regra inexistente ou de outro workspace, `404 NOT_FOUND`.',
        tags: ['split-rules'],
        params: WsIdParams,
        querystring: PreviewSplitQuery,
        response: {
          200: SplitPreview,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.previewSplitRule(tx, ws.id, req.params.id, req.query),
      ),
  );

  app.post(
    '/v1/workspaces/:workspaceId/split-rules',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Criar regra de divisão',
        description:
          'Cria uma regra de divisão com 1 a 10 participantes, sem pessoa repetida (`400`). ' +
          '`income_proportional` exige `income_cents` de cada um; `percent` exige `percent` ' +
          '(até 4 casas, soma 100); `equal` não pede nada. Campo de outro método é ignorado ' +
          '(gravado como `NULL`). Pessoa que não existe no workspace dá `422 INVALID_REFERENCE`. ' +
          'Os demais problemas voltam todos juntos num `422 BUSINESS_RULE`, um item por ' +
          'problema em `details`: `person_archived`, `percent_missing`, `income_missing`, ' +
          '`percent_sum`, `income_zero`, `min_participants` (`equal` e `income_proportional` ' +
          'pedem 2) e `self_required` (a pessoa "eu" precisa participar, exceto em `percent`, ' +
          'onde omiti-la equivale a 0%, como em "100% Mãe"). Devolve `201` com a regra, as ' +
          'proporções (`ratio`) e o cabeçalho `Location`.',
        tags: ['split-rules'],
        params: WsParams,
        body: CreateSplitRuleBody,
        response: {
          201: SplitRule,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const rule = await withWorkspace(req, ({ tx, ws }) =>
        service.createSplitRule(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/split-rules/${rule.id}`,
        rule,
      );
    },
  );

  app.patch(
    '/v1/workspaces/:workspaceId/split-rules/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar regra de divisão',
        description:
          'Edita nome, método e participantes, ou desarquiva (`"archived": false`). Caso típico: ' +
          'atualizar as rendas (`income_cents`) quando um salário muda. `participants` é a lista ' +
          '**completa** e substitui a anterior, com as mesmas validações do `POST` ' +
          '(`422 INVALID_REFERENCE` e `422 BUSINESS_RULE`). Trocar `method` exige mandar ' +
          '`participants` (`400`). Lançamentos já gravados **não mudam**: as partes são valores. ' +
          'Com `reapply_to_open_cycles: true`, as partes dos lançamentos desta regra em ciclos ' +
          '`open` e `planned` são recalculadas (os de ciclos `closed`, nunca) e a resposta traz ' +
          '`reapplied_transactions`; se um deles foi pago por outra pessoa e a regra tem um ' +
          'terceiro, nada muda e dá `422 third_party_share`, com `transaction_ids`. Inexistente ou de outro workspace dá `404 NOT_FOUND`. ' +
          'Arquivar é pelo `DELETE` (`archived: true` dá `400`).',
        tags: ['split-rules'],
        params: WsIdParams,
        body: UpdateSplitRuleBody,
        response: {
          200: UpdatedSplitRule,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.updateSplitRule(tx, ws.id, req.params.id, req.body),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/split-rules/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Arquivar regra de divisão',
        description:
          'Arquiva a regra: ela some da lista e do seletor "como dividir", mas os lançamentos ' +
          'antigos mantêm a referência. Regra usada por parcelamento ou recorrente **ativo** ' +
          '(mesmo critério do detalhe da regra: a partir do mês atual) dá `422 BUSINESS_RULE` ' +
          'com `issue: "rule_in_use"`, `installment_plan_ids` e `recurring_template_ids`. ' +
          'Parcelamentos cancelados ou terminados e recorrentes arquivados ou encerrados não ' +
          'impedem. Já arquivada devolve `204` sem mudar nada. Inexistente ou de outro ' +
          'workspace dá `404 NOT_FOUND`. Desarquivar é pelo `PATCH` (`"archived": false`).',
        tags: ['split-rules'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Arquivada.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.archiveSplitRule(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
