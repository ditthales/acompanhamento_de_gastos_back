// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import {
  CreateTransactionBody,
  ListTransactionsQuery,
  SettleTransactionBody,
  Transaction,
  TransactionDetail,
  TransactionList,
  UpdateTransactionBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `{ws}/transactions` (BE-070 a BE-077). */
export const transactionRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/transactions',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar lançamentos',
        description:
          'Lançamentos com filtros: a tela de lançamentos e os "blocos por cartão" da aba ' +
          'mensal. Excluídos nunca aparecem. Ordem: `occurred_on`, `created_at` e `id`, do mais ' +
          'novo para o mais antigo. Paginado por `cursor` (o `next_cursor` da página anterior; ' +
          'malformado dá `400`). `totals` soma o filtro inteiro, não só a página, no geral e por ' +
          'conta (`account_id: null` = sem conta), com despesa e receita separadas. O ' +
          '`expense_cents` de um cartão num ciclo bate com o valor da fatura, menos o que veio da anterior ' +
          '(`carried_in_cents`). `account_id` e `category_id` aceitam vários valores e `none`; ' +
          'categoria-pai inclui as subcategorias. `q` busca na descrição sem diferenciar ' +
          'maiúsculas nem acentos.',
        tags: ['transactions'],
        params: WsParams,
        querystring: ListTransactionsQuery,
        response: {
          200: TransactionList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listTransactions(tx, ws.id, req.query)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/transactions/:id',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Detalhar lançamento',
        description:
          'Um lançamento, para a tela de edição. Se for parcela, traz `installment_plan` (descrição, ' +
          'total de parcelas e valor de cada uma) para mostrar "6/10 de Notebook" e levar à ' +
          'edição do plano. Excluído ou de outro workspace dá `404`.',
        tags: ['transactions'],
        params: WsIdParams,
        response: {
          200: TransactionDetail,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getTransaction(tx, ws.id, req.params.id)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/transactions',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Lançar despesa, receita ou estorno',
        description:
          'Lança um item. Sem `cycle_id`, vai para o ciclo sugerido pela data e pela conta (compra ' +
          'no cartão vai para o ciclo em que a fatura vence); sem ciclo para a data dá ' +
          '`422 no_cycle_for_date`. **Pagamento:** no cartão, quem é paga é a fatura (`settled: ' +
          'true` dá `422 settle_statement_instead`); fora dele, sem `due_date` nasce pago (débito, ' +
          'Pix) e com `due_date` nasce pendente; `settled` informado é respeitado. **Divisão:** ' +
          '`split_rule_id` (partes pela regra) ou `shares` (partes manuais das outras pessoas, ' +
          'mesmo sinal do valor, soma em módulo até o valor), nunca os dois; receita não se ' +
          'divide. **Pago por outra pessoa:** `paid_by_person_id` numa despesa sem conta, com partes ' +
          'só de quem pagou; nasce pago, não entra no checklist e a minha parte ' +
          '(`my_amount_cents`) vira dívida minha no saldo da pessoa. ' +
          'Ciclo fechado dá `409 CYCLE_CLOSED`. Erros de negócio em `422 BUSINESS_RULE`: ' +
          '`no_cycle_for_date`, `settle_statement_instead`, `category_scope_mismatch`, ' +
          '`archived_reference`, `split_and_shares`, `income_cannot_be_split`, ' +
          '`person_archived`, `self_in_shares`, `share_sign`, `shares_exceed_amount`, ' +
          '`paid_by_requires_expense`, `paid_by_with_account`, `paid_by_always_settled`, ' +
          '`third_party_share`, `income_on_credit_card` (receita não fica em cartão; estorno é ' +
          'despesa negativa).',
        tags: ['transactions'],
        params: WsParams,
        body: CreateTransactionBody,
        response: {
          201: Transaction,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      const transaction = await withWorkspace(req, ({ tx, ws }) =>
        service.createTransaction(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/transactions/${transaction.id}`,
        transaction,
      );
    },
  );

  app.patch(
    '/v1/workspaces/:workspaceId/transactions/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Corrigir lançamento',
        description:
          'Corrige um lançamento, inclusive o ciclo (`cycle_id`). O ciclo atual e o de destino ' +
          'precisam estar abertos ou planejados (`409 CYCLE_CLOSED`). Mudar valor, tipo ou regra ' +
          'recalcula as partes pela regra; partes manuais que ficam inválidas com o novo valor ' +
          'dão `422 shares_exceed_amount` (reenvie `shares`). `split_rule_id: null` com ' +
          '`shares: []` deixa o gasto 100% meu. **Parcela:** só `notes`, `occurred_on` ' +
          'e, fora do cartão, o vencimento; o resto é do parcelamento (`422 ' +
          'managed_by_installment_plan`). Mudar o `due_date` de um lançamento de recorrente ou de ' +
          'parcela vale só para ele (`custom_dates`): o cadastro e os outros ciclos não mudam, e ' +
          'nenhum recálculo apaga a data. `custom_dates: false` volta à data do cadastro. ' +
          'Mudar o valor ou a divisão de um lançamento de recorrente também vale só para ele ' +
          '(`custom_amount`), e a edição do recorrente mantém o ajuste; `custom_amount: false` ' +
          'volta ao valor e à divisão do cadastro. Referência já arquivada que não ' +
          'mudou não dá erro. `paid_by_person_id` num lançamento de recorrente dá `422 ' +
          'paid_by_with_recurring`. Demais erros como no `POST`.',
        tags: ['transactions'],
        params: WsIdParams,
        body: UpdateTransactionBody,
        response: {
          200: Transaction,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.updateTransaction(tx, ws.id, req.params.id, req.body),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/transactions/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Excluir lançamento',
        description:
          'Exclui o lançamento (exclusão suave): ele some da lista, da fatura, do resumo, das ' +
          'categorias e do saldo das pessoas. Desfazer: `POST {ws}/transactions/{id}/restore` ' +
          'restaura o mesmo registro. **Parcela:** `422 managed_by_installment_plan` (cancele o ' +
          'parcelamento). Ciclo fechado dá `409 CYCLE_CLOSED`; já excluído, `404`.',
        tags: ['transactions'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Lançamento excluído.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => service.deleteTransaction(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/v1/workspaces/:workspaceId/transactions/:id/settle',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Marcar lançamento como pago ou recebido',
        description:
          'O `pg` do checklist para uma conta avulsa (condomínio, luz) ou uma receita (salário). ' +
          '`settled_at` é opcional (padrão: agora) e o corpo também. Já pago devolve `200` sem ' +
          'mudança. **Cartão:** quem é paga é a fatura, então dá `422 settle_statement_instead` ' +
          'com o `statement_id` (use `POST {ws}/statements/{id}/settle`). Ciclo fechado dá ' +
          '`409 CYCLE_CLOSED`.',
        tags: ['transactions'],
        params: WsIdParams,
        body: SettleTransactionBody,
        response: {
          200: Transaction,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.settleTransaction(tx, ws.id, req.params.id, req.body),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/transactions/:id/settle',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Desfazer pagamento do lançamento',
        description:
          'Desfaz o `pg` (marcou errado): `settled_at` volta a `null` e o item volta a pendente no ' +
          'checklist e no resumo. Já pendente devolve `200` sem mudança. **Cartão:** `422 ' +
          'settle_statement_instead` com o `statement_id` (use `DELETE ' +
          '{ws}/statements/{id}/settle`). Pago por outra pessoa: `422 paid_by_always_settled`. ' +
          'Quitado por um acerto com a pessoa: `422 settled_with_person` (exclua o acerto). ' +
          'Ciclo fechado dá `409 CYCLE_CLOSED`.',
        tags: ['transactions'],
        params: WsIdParams,
        response: {
          200: Transaction,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.unsettleTransaction(tx, ws.id, req.params.id)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/transactions/:id/restore',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Restaurar lançamento excluído',
        description:
          'O "Desfazer" da exclusão: devolve o lançamento exatamente como era (mesmo `id`, ' +
          'partes, `split_rule_id`, `recurring_template_id` e situação de pagamento), mesmo que ' +
          'a conta, a categoria ou a regra tenham sido arquivadas depois. Não excluído devolve ' +
          '`200` sem mudança. Só vale para exclusões das últimas 24 horas (`422 ' +
          'restore_expired`). Parcela excluída pelo parcelamento dá `422 ' +
          'managed_by_installment_plan`. Ciclo fechado dá `409 CYCLE_CLOSED`.',
        tags: ['transactions'],
        params: WsIdParams,
        response: {
          200: Transaction,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.restoreTransaction(tx, ws.id, req.params.id)),
  );

  done();
};
