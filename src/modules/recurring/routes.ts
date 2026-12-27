// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  CreateRecurringTemplateBody,
  CreateRecurringTemplateResult,
  ListRecurringTemplatesQuery,
  RecurringTemplateList,
  UpdateRecurringTemplateBody,
  UpdateRecurringTemplateResult,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/recurring-templates` (BE-090 a BE-093). */
export const recurringRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/recurring-templates',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar modelos recorrentes',
        description:
          'Os modelos recorrentes: receitas primeiro, depois por `day_of_month` (sem dia no fim) ' +
          'e descrição. Arquivados só com `include_archived=true`; `type` filtra por despesa ou ' +
          'receita. `is_active_now`: não arquivado e o mês do ciclo aberto (ou o corrente) está ' +
          'no intervalo. `totals` soma por tipo os ativos agora, qualquer que seja o filtro ' +
          '(útil no onboarding).',
        tags: ['recurring'],
        params: WsParams,
        querystring: ListRecurringTemplatesQuery,
        response: {
          200: RecurringTemplateList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listTemplates(tx, ws.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/recurring-templates',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Criar modelo recorrente',
        description:
          'Salário, mesada, condomínio, assinatura: o que se repete todo ciclo. Com ' +
          '`apply_to_open_cycles` (padrão `true`), já cria o lançamento nos ciclos abertos e ' +
          'planejados cujo mês está entre `starts_on_month` e `ends_on_month` ' +
          '(`generated_transactions`); os próximos ciclos recebem o item ao serem criados. O ' +
          'lançamento nasce pendente, com vencimento no `day_of_month` (sem vencimento no ' +
          'cartão). Referências como em `POST {ws}/transactions`. `ends_on_month` antes do ' +
          'início dá `400`. Erros de negócio em `422 BUSINESS_RULE`: `income_cannot_be_split`, ' +
          '`archived_reference`, `category_scope_mismatch`, `income_on_credit_card` (receita não ' +
          'fica em cartão) e os da divisão manual (`shares`), como no lançamento.',
        tags: ['recurring'],
        params: WsParams,
        body: CreateRecurringTemplateBody,
        response: {
          201: CreateRecurringTemplateResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const result = await withWorkspace(req, ({ tx, ws }) =>
        service.createTemplate(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/recurring-templates/${result.template.id}`,
        result,
      );
    },
  );

  app.patch(
    '/v1/workspaces/:workspaceId/recurring-templates/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar modelo recorrente',
        description:
          'O condomínio subiu, o salário mudou: edita-se o modelo. Só os campos enviados mudam. ' +
          'Por padrão a mudança vale só para os próximos ciclos. Com `apply_to_pending: true`, ' +
          'também reescreve os lançamentos deste modelo ainda pendentes em ciclos não fechados ' +
          '(descrição, valor, referências, vencimento e partes); os pagos não mudam ' +
          '(`updated_transactions`). `archived: false` desarquiva. Validações como na criação, ' +
          'sobre o resultado: `ends_on_month` antes do início dá `400`; erros de negócio em ' +
          '`422 BUSINESS_RULE`: `income_cannot_be_split`, `archived_reference` (só nas ' +
          'referências alteradas), `category_scope_mismatch`, `income_on_credit_card` e ' +
          '`shares_exceed_amount` (valor novo menor que as partes: reenvie `shares`).',
        tags: ['recurring'],
        params: WsIdParams,
        body: UpdateRecurringTemplateBody,
        response: {
          200: UpdateRecurringTemplateResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.updateTemplate(tx, ws.id, req.params.id, req.body),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/recurring-templates/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Arquivar modelo recorrente',
        description:
          'Arquiva o modelo: ele para de gerar lançamento nos ciclos criados depois. Os ' +
          'lançamentos já gerados ficam (apague-os pelo `DELETE {ws}/transactions/{id}`, se ' +
          'quiser). Devolve `204`; arquivar de novo também dá `204`. Desarquivar é pelo `PATCH` ' +
          '(`"archived": false`).',
        tags: ['recurring'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Modelo arquivado.'),
          ...errorResponses(401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.archiveTemplate(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  done();
};
