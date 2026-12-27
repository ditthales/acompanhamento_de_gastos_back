// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  ByAccount,
  ByAccountQuery,
  CancelInstallmentPlanBody,
  CancelInstallmentPlanResult,
  CreateInstallmentPlanBody,
  CreateInstallmentPlanResult,
  GetInstallmentPlanQuery,
  InstallmentPlanDetail,
  InstallmentPlanList,
  ListInstallmentPlansQuery,
  Projection,
  ProjectionQuery,
  UpdateInstallmentPlanBody,
  UpdateInstallmentPlanResult,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/installment-plans` e `{ws}/installments` (BE-080 a BE-086). */
export const installmentRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/installment-plans',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar parcelamentos (tabela de Prestações)',
        description:
          'Cada parcelamento ou empréstimo com a situação no mês de referência (`month`, padrão o ' +
          'do ciclo aberto): parcela atual, restantes, saldo devedor e a minha parte pela regra. ' +
          'Filtra por `type` (padrão `expense`, o que eu pago; `income`, o que me pagam), por ' +
          '`state` (padrão `active`; `all` traz todos) e por `account_id`. Ordem: os ' +
          'que terminam antes primeiro, depois pela descrição. `totals` soma só os planos ' +
          '**ativos no mês**, qualquer que seja o `state`, no geral e por responsável (`mine`, ' +
          '`shared`, `others`), com a proporção real da regra em vez do `/2` da planilha.',
        tags: ['installments'],
        params: WsParams,
        querystring: ListInstallmentPlansQuery,
        response: {
          200: InstallmentPlanList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listPlans(tx, ws.id, req.query)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/installment-plans/:id',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Detalhar parcelamento',
        description:
          'O plano (situação no mês `month`, padrão o do ciclo aberto) e todas as parcelas, da 1ª ' +
          'à última. `generated`: virou lançamento (`transaction_id`, `cycle_id` e `is_settled`; ' +
          'no cartão, pago = fatura paga). `future`: o ciclo do mês ainda não existe; a parcela ' +
          'nasce quando ele for criado. `not_generated`: não vai nascer, porque o mês é anterior ' +
          'ao primeiro ciclo do app (normal em compras antigas), o ciclo do mês está fechado ou ' +
          'o plano foi cancelado. Plano de outro workspace dá `404`.',
        tags: ['installments'],
        params: WsIdParams,
        querystring: GetInstallmentPlanQuery,
        response: {
          200: InstallmentPlanDetail,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.getPlan(tx, ws.id, req.params.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/installment-plans',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Registrar parcelamento ou empréstimo',
        description:
          'Registra uma compra parcelada ou um empréstimo, nova ou antiga. Com `type: income`, é ' +
          'o que uma pessoa me paga em parcelas (emprestei e recebo em 10x): leva ' +
          '`counterparty_person_id` e, se combinado, `due_day`, no lugar da conta, e cada parcela ' +
          'é uma receita que entra na conta da pessoa. Em `expense`, `counterparty_person_id` diz ' +
          'para quem vai o dinheiro (ela pagou à vista e eu devolvo em 24x): a parcela entra no que ' +
          'eu pago a ela, e a conta passa a ser opcional. **Valor:** ' +
          '`installment_amount_cents` ou `total_amount_cents`. A soma das parcelas é sempre ' +
          'igual ao total: a primeira leva a diferença de centavos (R$ 100,00 em 3x = 33,34 + ' +
          '33,33 + 33,33), ou o valor de `first_installment_amount_cents`. ' +
          '**Início:** `first_reference_month`, ou `current_installment` + ' +
          '`current_reference_month` para compra antiga ("estou na 6ª em dez/26" → 1ª em ' +
          'jul/26). Gera na hora as parcelas que caem nos ciclos abertos ou planejados que já ' +
          'existem (`generated_transactions`); ciclo fechado não recebe parcela, e as demais ' +
          'nascem quando o ciclo for criado. `status` é a situação no mês do ciclo aberto. A ' +
          'descrição não leva o `X/Y` (`400`). Erros de negócio em `422 BUSINESS_RULE`: ' +
          '`amount_required`, `total_too_small` (menos de 1 centavo por parcela), ' +
          '`installments_do_not_match_total` (vem com `suggestion`: ' +
          '`first_installment_amount_cents` e `installment_amount_cents` que somam o total), ' +
          '`start_required`, `current_out_of_range`, `account_archived`, ' +
          '`archived_reference` (categoria, pessoa ou regra), `category_scope_mismatch`, ' +
          '`account_required`, `person_required`, `self_person`, `income_cannot_be_split`, ' +
          '`account_not_allowed`, `person_on_credit_card` (no cartão, quem se paga é a fatura), ' +
          '`due_day_not_allowed`.',
        tags: ['installments'],
        params: WsParams,
        body: CreateInstallmentPlanBody,
        response: {
          201: CreateInstallmentPlanResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const result = await withWorkspace(req, ({ tx, ws }) =>
        service.createPlan(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/installment-plans/${result.plan.id}`,
        result,
      );
    },
  );

  app.patch(
    '/v1/workspaces/:workspaceId/installment-plans/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Corrigir parcelamento',
        description:
          'Corrige o plano; só os campos enviados mudam. Depois sincroniza as parcelas dos ' +
          'ciclos abertos e planejados: as que continuam no intervalo recebem descrição, conta, ' +
          'categoria, valor e partes novos (`updated`); as que saíram, por exemplo ao reduzir de ' +
          '12 para 10, são excluídas (`deleted`); as que entraram são criadas (`created`). Mudar ' +
          '`first_reference_month` renumera as parcelas (recriadas, contam em `updated`). Ciclo ' +
          'fechado não muda. O `occurred_on` que o usuário editou numa parcela é mantido. ' +
          'Valor novo menor que as partes manuais dá `422 shares_exceed_amount` (reenvie `shares`). ' +
          '`total_amount_cents` divide de novo, como no `POST`; mudar só a parcela ou só a ' +
          'quantidade ajusta o total do plano para a soma. Erros de negócio em ' +
          '`422 BUSINESS_RULE`: `plan_cancelled`, `account_archived`, `total_too_small`, ' +
          '`installments_do_not_match_total` (com `suggestion`), ' +
          '`installment_number_in_closed_cycle` (o novo mês inicial daria a uma parcela de ciclo ' +
          'aberto o número de uma parcela que já está num ciclo fechado; vem com ' +
          '`installment_number`), ' +
          '`archived_reference` (categoria, pessoa ou regra novas), `category_scope_mismatch`. O ' +
          '`type` não muda, e os campos de um tipo dão no outro os mesmos erros do `POST`.',
        tags: ['installments'],
        params: WsIdParams,
        body: UpdateInstallmentPlanBody,
        response: {
          200: UpdateInstallmentPlanResult,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.updatePlan(tx, ws.id, req.params.id, req.body)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/installment-plans/:id/cancel',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Quitar ou cancelar parcelamento',
        description:
          'Quitação antecipada ou cancelamento: o plano para de gerar parcelas, sai da projeção ' +
          'e fica com `status.state: cancelled`. As parcelas a partir de ' +
          '`effective_reference_month` (padrão: o mês seguinte ao do ciclo aberto, então a ' +
          'parcela do mês atual fica) em ciclos abertos e planejados são excluídas (suave); ciclo ' +
          'fechado não muda. O mês da parcela é o do ciclo em que ela está. O valor pago na ' +
          'quitação é um lançamento comum, criado à parte (`POST {ws}/transactions`). Já ' +
          'cancelado devolve `200` com `deleted: 0`. O corpo pode ser omitido.',
        tags: ['installments'],
        params: WsIdParams,
        body: CancelInstallmentPlanBody,
        response: {
          200: CancelInstallmentPlanResult,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.cancelPlan(tx, ws.id, req.params.id, req.body)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/installment-plans/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Excluir parcelamento',
        description:
          'Apaga o parcelamento e **todas** as parcelas dele, pagas ou não: somem da lista, da ' +
          'projeção, dos lançamentos, das faturas, do checklist e da conta das pessoas, e nenhum ' +
          'ciclo novo recebe parcela. Vale para plano ativo, terminado ou cancelado, e não dá para ' +
          'desfazer. Os acertos já registrados com a pessoa ficam. Ciclo fechado não muda: com ' +
          'parcela em algum deles, nada é excluído e vem `422 BUSINESS_RULE` ' +
          '`installments_in_closed_cycles`, com `cycles` (`id` e `label` de cada um). Reabra os ' +
          'ciclos, ou use `cancel`, que mantém o histórico. Já excluído dá `404`.',
        tags: ['installments'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Parcelamento excluído.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.deletePlan(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/installments/projection',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Projeção de término das prestações',
        description:
          'Para cada um dos `months` meses (padrão 24, máximo 120) a partir de `from` (padrão: o ' +
          'mês do ciclo aberto), quanto se paga de parcelas (`total_cents`) e quanto alivia ' +
          'porque algum plano termina naquele mês (`ending_cents`, `ending_count`): no mês ' +
          'seguinte, `total_cents` cai por esse valor. `my_*` usa a proporção real da regra de ' +
          'cada plano (0 numa regra sem "eu"), em vez do `/2` fixo da planilha. Planos ' +
          'cancelados e os que uma pessoa me paga não entram. Mês sem plano vem com zeros.',
        tags: ['installments'],
        params: WsParams,
        querystring: ProjectionQuery,
        response: {
          200: Projection,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getProjection(tx, ws.id, req.query)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/installments/by-account',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Saldo devedor por credor',
        description:
          'O consolidado de prestações da aba `divisão`: para cada cartão, loja, empréstimo ou ' +
          'pessoa para quem vai o dinheiro (`person_id`) ' +
          'com plano ativo no mês (`month`, padrão o do ciclo aberto), quantos planos, quanto ' +
          'falta pagar depois da parcela atual (`outstanding_cents`), quanto se paga por mês ' +
          '(`monthly_cents`) e a minha parte do saldo pela regra de cada plano. ' +
          '`max_remaining` conta só os planos com até N parcelas restantes. Do maior saldo ao ' +
          'menor. Sem `max_remaining`, a soma de `outstanding_cents` é o saldo devedor total de ' +
          '`GET {ws}/installment-plans`. O que uma pessoa me paga não entra.',
        tags: ['installments'],
        params: WsParams,
        querystring: ByAccountQuery,
        response: {
          200: ByAccount,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getByAccount(tx, ws.id, req.query)),
  );

  done();
};
