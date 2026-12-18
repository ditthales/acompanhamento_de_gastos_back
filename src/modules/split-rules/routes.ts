// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { created } from '../../lib/http.js';
import { CreateSplitRuleBody, ListSplitRulesQuery, SplitRule, SplitRuleList } from './schemas.js';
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

  done();
};
