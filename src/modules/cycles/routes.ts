// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { created } from '../../lib/http.js';
import { errorResponses, WsIdParams, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { deleteAgreement, putAgreement } from './agreement.js';
import { adjustBankBalance, deleteBankBalance, putBankBalance } from './bank-balance.js';
import { deleteCycle, previewCycleDeletion } from './deletion.js';
import { getDueItems } from './due-items.js';
import {
  AdjustBankBalanceBody,
  Agreement,
  AgreementParams,
  CloseCycleQuery,
  ClosedCycle,
  CreateCycleBody,
  CreatedCycle,
  CycleDeletionPreview,
  CycleDetail,
  CycleList,
  CycleSuggestion,
  CycleSummary,
  CyclePeopleBalances,
  ChecklistQuery,
  CategoryTotalsQuery,
  CategoryTotals,
  StatementList,
  StatementClosePreview,
  SettleStatementBody,
  CloseStatementBody,
  ClosePreviewQuery,
  Statement,
  CycleChecklist,
  Cycle,
  DueItems,
  DueItemsQuery,
  ListCyclesQuery,
  OpenCycleBody,
  PutAgreementBody,
  PutBankBalanceBody,
  SuggestCycleQuery,
  UpdateCycleBody,
  UpdatedCycle,
  UpdateStatementBody,
} from './schemas.js';
import * as service from './service.js';
import { closeStatement, previewStatementClose, reopenStatement } from './statement-close.js';
import {
  listCycleStatements,
  settleStatement,
  unsettleStatement,
  updateStatement,
} from './statements.js';

/** Rotas de `{ws}/cycles` (BE-050 em diante). */
export const cycleRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/cycles',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Listar ciclos',
        description:
          'Ciclos do workspace (as abas mensais), do mais novo para o mais antigo ' +
          '(`reference_month` decrescente). Filtros: `status` (aceita vários), `from` e `to` ' +
          '(mês de referência, dia 1, inclusive) e `limit` (padrão 24, máximo 120). Não há ' +
          'cursor: para ver ciclos mais antigos, peça de novo com `to` = mês anterior ao último ' +
          'recebido.',
        tags: ['cycles'],
        params: WsParams,
        querystring: ListCyclesQuery,
        response: {
          200: CycleList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.listCycles(tx, ws.id, req.query)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/cycles',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Abrir ciclo',
        description:
          'Abre um ciclo novo, o equivalente a "duplicar a aba". Só `reference_month` é ' +
          'obrigatório: o ciclo começa no dia seguinte ao fim do anterior (ou no próprio mês, se ' +
          'for o primeiro), termina um mês depois menos um dia e ganha o nome das abas. Na mesma ' +
          'transação, cria uma fatura por cartão ativo, os lançamentos dos recorrentes ativos no ' +
          'mês, as parcelas que caem nele e o aporte de cada reserva ativa, e traz os saldos das pessoas e os restos de fatura ' +
          'que ficaram em ciclos fechados anteriores; `generated` traz os contadores. `status: "open"` com ' +
          'outro ciclo aberto dá `409 OPEN_CYCLE_EXISTS`, a menos que `close_current: true`, que ' +
          'fecha o atual. Datas que cruzam outro ciclo dão `409 CYCLE_OVERLAP`; mês repetido, ' +
          '`409 REFERENCE_MONTH_TAKEN`. Devolve `201` com o cabeçalho `Location`.',
        tags: ['cycles'],
        params: WsParams,
        body: CreateCycleBody,
        response: {
          201: CreatedCycle,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      const result = await withWorkspace(req, ({ tx, ws }) =>
        service.createCycle(tx, ws.id, req.body),
      );
      return created(
        reply,
        `/v1/workspaces/${req.params.workspaceId}/cycles/${result.cycle.id}`,
        result,
      );
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/suggest',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Sugerir ciclo de um lançamento',
        description:
          'Diz em qual ciclo cai um lançamento, pela data e pela conta, para o formulário ' +
          'pré-selecionar (o usuário pode trocar). Fora do cartão, é o ciclo que contém `date`. No ' +
          'cartão de crédito, é o ciclo em que **vence** a fatura da compra: o primeiro cuja fatura ' +
          'fecha em `date` ou depois. Quando não é o que contém a data, o motivo é ' +
          '`after_card_closing`. Se o ciclo calculado não existe, ' +
          '`cycle` é `null` e `reference_month` diz o mês esperado, para o frontend oferecer ' +
          '"criar ciclo". Sem ciclo que contenha a data (`no_cycle_for_date`), `reference_month` ' +
          'é uma aproximação: o dia 1 do mês da data. Conta de outro workspace dá ' +
          '`422 INVALID_REFERENCE`.',
        tags: ['cycles'],
        params: WsParams,
        querystring: SuggestCycleQuery,
        response: {
          200: CycleSuggestion,
          ...errorResponses(400, 401, 404, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.suggestCycle(tx, ws.id, req.query.date, req.query.account_id),
      ),
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Ver ciclo',
        description:
          'O ciclo, com `previous_id` e `next_id`: os ciclos anterior e seguinte pelo ' +
          '`reference_month`, para navegar entre os meses (`null` nas pontas). Ciclo que não ' +
          'existe no workspace dá `404 NOT_FOUND`.',
        tags: ['cycles'],
        params: WsIdParams,
        response: {
          200: CycleDetail,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getCycle(tx, ws.id, req.params.id)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id/summary',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Resumo do ciclo',
        description:
          'O Resumo do mês da planilha: quanto falta receber (`pending_income_cents`), quanto ' +
          'falta pagar (`pending_expense_cents`) e o saldo projetado, mais os totais e contagens ' +
          'do checklist (faturas, contas, valores a receber de pessoas, o que eu devo a elas e o que ' +
          'falta gastar dos orçamentos abertos, `budget_reserved_cents`). ' +
          'Marcar um item como pago reduz o `pending_*` pelo valor dele. Com o saldo no banco ' +
          'informado (`bank_balance_cents`), ele entra no projetado e o pagamento sai dele, então o ' +
          'projetado não muda. Ciclo vazio devolve tudo 0. Ciclo que não ' +
          'existe no workspace dá `404 NOT_FOUND`.',
        tags: ['cycles'],
        params: WsIdParams,
        response: {
          200: CycleSummary,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.getCycleSummary(tx, ws.id, req.params.id)),
  );

  app.put(
    '/v1/workspaces/:workspaceId/cycles/:id/bank-balance',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Informar o saldo no banco',
        description:
          'Guarda (ou corrige) quanto há no banco agora. O valor entra no saldo projetado do ciclo ' +
          'atual e, daí em diante, acompanha o checklist: pagar uma conta tira dele, receber soma, e ' +
          'desmarcar, editar ou excluir desfaz a diferença. O que já estava marcado não é descontado. ' +
          'Ao abrir outro ciclo, o saldo segue para ele. Só o ciclo `open`: planejado dá ' +
          '`422 BUSINESS_RULE` (`issue: "not_open"`); fechado, `409 CYCLE_CLOSED`. Devolve o resumo ' +
          'do ciclo.',
        tags: ['cycles'],
        params: WsIdParams,
        body: PutBankBalanceBody,
        response: {
          200: CycleSummary,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        putBankBalance(tx, ws.id, req.params.id, req.body.balance_cents),
      ),
  );

  app.post(
    '/v1/workspaces/:workspaceId/cycles/:id/bank-balance/adjust',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Somar ou tirar do saldo no banco',
        description:
          'Soma (`amount_cents` positivo) ou tira (negativo) do saldo de agora, para o que não está no ' +
          'checklist. Não cria lançamento. O saldo pode ficar negativo. Não é idempotente: repetir ' +
          'ajusta de novo. Sem saldo informado dá `422 BUSINESS_RULE` (`issue: "no_bank_balance"`); ' +
          'ciclo planejado, `422 not_open`; fechado, `409 CYCLE_CLOSED`. Devolve o resumo do ciclo.',
        tags: ['cycles'],
        params: WsIdParams,
        body: AdjustBankBalanceBody,
        response: {
          200: CycleSummary,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        adjustBankBalance(tx, ws.id, req.params.id, req.body.amount_cents),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/cycles/:id/bank-balance',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Remover o saldo no banco',
        description:
          'O ciclo atual deixa de contar o saldo no banco, e o projetado volta a ser só o que falta ' +
          'receber menos o que falta pagar. `204` mesmo se não havia saldo. Ciclo planejado dá ' +
          '`422 not_open`; fechado, `409 CYCLE_CLOSED`.',
        tags: ['cycles'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Saldo removido.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => deleteBankBalance(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id/people-balances',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Saldos por pessoa no ciclo',
        description:
          'Para o painel do ciclo: quanto cada pessoa me deve neste ciclo e de onde vem o valor ' +
          '(compras, o que eu devo a ela, acertos, transferências, combinado e previsão), e o que ficou de ciclos anteriores (`previous_balance_cents`, soma dos saldos ' +
          'nos ciclos com mês de referência anterior). Pessoas sem movimento nem previsão no ciclo e ' +
          'sem saldo anterior não aparecem; arquivadas com saldo aparecem; "eu" nunca. Ciclo que ' +
          'não existe no workspace dá `404 NOT_FOUND`.',
        tags: ['settlements'],
        params: WsIdParams,
        response: {
          200: CyclePeopleBalances,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.getCyclePeopleBalances(tx, ws.id, req.params.id)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id/checklist',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Checklist do ciclo',
        description:
          'O checklist de despesas e receitas da planilha (a coluna `pg`): faturas de cartão, ' +
          'lançamentos fora do cartão, valores a receber de pessoas, o que eu devo a elas e os ' +
          'aportes e retiradas das reservas, cada um com `is_settled` e `pending_cents` (quanto ainda falta). ' +
          'Cada item diz, por `item_kind`, como marcá-lo como pago: `statement` → ' +
          '`POST {ws}/statements/{id}/settle`; `transaction` → `POST {ws}/transactions/{id}/settle`; ' +
          '`goal_contribution` → `POST {ws}/goals/{id}/movements` com `fulfill_plan: true`; ' +
          '`receivable` e `payable` → `POST {ws}/settlements` com o que falta. O item `budget` é o que ' +
          'falta gastar de um orçamento aberto, e sai com ' +
          '`POST {ws}/cycles/{id}/budgets/{categoryId}/close`. Com valor combinado, só ' +
          'o combinado conta em `pending_cents`, e o resto aparece previsto (`forecast_in_cents`) no ' +
          'próximo ciclo não fechado. Pendentes primeiro, ' +
          'depois por vencimento e nome. Filtros `type` e `pending_only`. O total pendente bate com o resumo ' +
          '(`GET {ws}/cycles/{id}/summary`). Ciclo que não existe no workspace dá `404 NOT_FOUND`.',
        tags: ['cycles'],
        params: WsIdParams,
        querystring: ChecklistQuery,
        response: {
          200: CycleChecklist,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.getCycleChecklist(tx, ws.id, req.params.id, req.query),
      ),
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id/category-totals',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Totais por categoria do ciclo',
        description:
          'Os totais de despesas por categoria e a pizza da planilha, com os lançamentos de ' +
          'todas as contas (receitas não entram). `group_by=parent` soma as subcategorias na ' +
          'categoria-pai. `amount_cents` é sempre o valor cheio e `my_amount_cents` a minha ' +
          'parte; `share` escolhe qual dos dois entra em `total_cents`, `percent` e na ordenação. ' +
          'Lançamentos sem categoria vêm como "Sem categoria" (`category_id: null`). ' +
          '`positive_balance_cents` é a fatia "Saldo positivo" (`max(saldo projetado, 0)`), que ' +
          'não é categoria; nem `budget_reserved_cents`, o que falta gastar dos orçamentos. Estornos podem deixar uma linha negativa: a API devolve o valor real. ' +
          '`reconciliation` traz as parcelas que levam do total por categoria ao total de despesas do resumo. ' +
          'Ciclo que não existe no workspace dá `404 NOT_FOUND`.',
        tags: ['cycles'],
        params: WsIdParams,
        querystring: CategoryTotalsQuery,
        response: {
          200: CategoryTotals,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.getCategoryTotals(tx, ws.id, req.params.id, req.query),
      ),
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id/statements',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Faturas do ciclo',
        description:
          'As faturas dos cartões no ciclo, com valor e situação. `amount_cents` soma as ' +
          'despesas não excluídas do cartão no ciclo (estornos reduzem; receitas, como cashback, ' +
          'não entram) e o resto da fatura anterior (`carried_in_cents`); `transactions_count` conta só ' +
          'os lançamentos. Fatura sem lançamentos ' +
          'vem com 0. Pela ordem das contas. Ciclo que não existe no workspace dá ' +
          '`404 NOT_FOUND`.',
        tags: ['cycles'],
        params: WsIdParams,
        response: {
          200: StatementList,
          ...errorResponses(400, 401, 404, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => listCycleStatements(tx, ws.id, req.params.id)),
  );

  app.patch(
    '/v1/workspaces/:workspaceId/cycles/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Editar ciclo',
        description:
          'Edita `label`, `notes` (`null` apaga) e as datas. Só os campos enviados mudam; `{}` ' +
          'devolve o ciclo como está. `reference_month` e `status` não mudam por aqui (`400`). ' +
          'Ciclo fechado aceita só `label` e `notes`: datas dão `409 CYCLE_CLOSED`. Datas que ' +
          'cruzam outro ciclo dão `409 CYCLE_OVERLAP`. Mudar datas recalcula fechamento e ' +
          'vencimento das faturas não pagas e dos lançamentos pendentes que vieram de recorrente ou ' +
          'de parcelamento (`due_dates_updated` diz quantos). O que já foi pago, o que foi lançado ' +
          'à mão e as datas ajustadas pelo usuário não mudam. Lançamentos que ficam fora do novo ' +
          'intervalo não são movidos, e `transactions_outside_range` diz quantos são.',
        tags: ['cycles'],
        params: WsIdParams,
        body: UpdateCycleBody,
        response: {
          200: UpdatedCycle,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.updateCycle(tx, ws.id, req.params.id, req.body)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/cycles/:id/open',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Tornar ciclo o atual',
        description:
          'Torna um ciclo `planned` o atual (`open`): a aba `(s)` vira `(a)`. Havendo outro ' +
          'aberto, dá `409 OPEN_CYCLE_EXISTS`, a menos que `close_current: true`, que o fecha ' +
          'antes, na mesma transação, e passa os saldos das pessoas e os restos de fatura ' +
          'para o próximo ciclo não fechado. Ciclo já aberto devolve `200` sem mudança. Ciclo fechado ' +
          'dá `422 BUSINESS_RULE` (`issue: "use_reopen"`): use a reabertura. O corpo é opcional.',
        tags: ['cycles'],
        params: WsIdParams,
        body: OpenCycleBody,
        response: {
          200: Cycle,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => service.openCycle(tx, ws.id, req.params.id, req.body)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/cycles/:id/close',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Fechar ciclo',
        description:
          'Fecha o ciclo: ele vira somente leitura (`status: "closed"`, `closed_at`). Ciclo ' +
          '`open` ou `planned` pode ser fechado. Itens pendentes no checklist (faturas, contas ' +
          'não pagas e aportes não feitos) não impedem: a resposta traz `pending_items` para o frontend avisar. O ' +
          'saldo de cada pessoa e o resto de cada fatura paga em parte passam para o próximo ciclo ' +
          'não fechado e vêm em `carryovers`; sem próximo ciclo, `to_cycle` é `null` e eles ' +
          'passam quando ele for criado. Fatura sem pagamento registrado e aporte não feito não passam. Os orçamentos padrão ' +
          'ficam gravados no ciclo, para mudanças futuras não alterarem o histórico. Com `dry_run=true` devolve o mesmo sem fechar, para conferir antes. ' +
          'Fechar um ciclo já fechado devolve `200` com o estado atual.',
        tags: ['cycles'],
        params: WsIdParams,
        querystring: CloseCycleQuery,
        response: {
          200: ClosedCycle,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        service.closeCycleById(tx, ws.id, req.params.id, req.query.dry_run),
      ),
  );

  app.post(
    '/v1/workspaces/:workspaceId/cycles/:id/reopen',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Reabrir ciclo',
        description:
          'Reabre um ciclo fechado para corrigir algo (lançamento esquecido, valor errado). Ele ' +
          'volta como `planned`, não como `open`, para não disputar com o ciclo atual, e ' +
          '`closed_at` vira `null`. O frontend mostra "Reaberto" quando um ciclo `planned` é ' +
          'anterior ao `open`. Ciclo que não está fechado dá `422 BUSINESS_RULE` ' +
          '(`issue: "not_closed"`). Os saldos e restos de fatura que passaram para frente voltam; ' +
          'se foram para um ciclo que já fechou, nada muda e dá `422 carryover_in_closed_cycle`, ' +
          'com o `cycle_id` a reabrir primeiro. Para fechar de novo, use `POST {ws}/cycles/{id}/close`.',
        tags: ['cycles'],
        params: WsIdParams,
        response: {
          200: Cycle,
          ...errorResponses(401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => service.reopenCycle(tx, ws.id, req.params.id)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/cycles/:id/deletion-preview',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Conferir antes de excluir ciclo',
        description:
          'Conta o que o usuário fez no ciclo e que não volta se ele for excluído, para o frontend ' +
          'avisar antes. É só um aviso: nada disso impede a exclusão. Recorrentes, parcelas, ' +
          'faturas e aportes não contam, porque são gerados de novo se o ciclo for recriado. Não ' +
          'apaga nada. Ciclo `open` ou `closed` dá `422 BUSINESS_RULE` (`issue: "not_planned"`), ' +
          'como no `DELETE`.',
        tags: ['cycles'],
        params: WsIdParams,
        response: {
          200: CycleDeletionPreview,
          ...errorResponses(400, 401, 403, 404, 422, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => previewCycleDeletion(tx, ws.id, req.params.id)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/cycles/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Excluir ciclo planejado',
        description:
          'Apaga um ciclo `planned` (futuro ou reaberto) e **tudo** o que está nele: lançamentos, ' +
          'pagos ou não, faturas, acertos, movimentos de reservas, combinados e orçamentos do ciclo. ' +
          'Não dá para desfazer; confira antes com `deletion-preview`. Recorrentes, parcelamentos, ' +
          'reservas e os outros ciclos continuam, e o mês fica livre para um ciclo novo. Saldos e ' +
          'restos de fatura que tinham vindo de ciclos fechados passam para o próximo ciclo não ' +
          'fechado ou, sem ele, esperam o próximo ciclo criado. Ciclo `open` ou `closed` dá ' +
          '`422 BUSINESS_RULE` (`issue: "not_planned"`). Já excluído dá `404`.',
        tags: ['cycles'],
        params: WsIdParams,
        response: {
          204: z.null().describe('Ciclo excluído.'),
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) => deleteCycle(tx, ws.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.put(
    '/v1/workspaces/:workspaceId/cycles/:id/people/:personId/agreement',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Combinar quanto a pessoa paga no ciclo',
        description:
          'Guarda (ou troca) quanto a pessoa vai pagar neste ciclo. Só o combinado, menos o que ' +
          'ela já pagou, conta no saldo projetado; o resto do saldo aparece como previsto no ' +
          'próximo ciclo não fechado. Compra nova aumenta o previsto, não o combinado. Combinado ' +
          'maior que o saldo conta o saldo; 0 vale ("este mês ela não paga nada"); com saldo ' +
          'negativo, fica guardado sem efeito. O saldo real não muda, e ao fechar o ciclo é ele ' +
          'que passa para o seguinte. Pessoa "eu" dá `422 self_person`; arquivada, ' +
          '`422 person_archived`; ciclo fechado, `409 CYCLE_CLOSED`.',
        tags: ['settlements'],
        params: AgreementParams,
        body: PutAgreementBody,
        response: {
          200: Agreement,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        putAgreement(tx, ws.id, req.params.id, req.params.personId, req.body),
      ),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/cycles/:id/people/:personId/agreement',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Remover o combinado',
        description:
          'Remove o valor combinado: volta a contar o saldo inteiro da pessoa no ciclo. `204` ' +
          'mesmo se não havia combinado. Ciclo fechado dá `409 CYCLE_CLOSED`.',
        tags: ['settlements'],
        params: AgreementParams,
        response: {
          204: z.null().describe('Combinado removido.'),
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    async (req, reply) => {
      await withWorkspace(req, ({ tx, ws }) =>
        deleteAgreement(tx, ws.id, req.params.id, req.params.personId),
      );
      return reply.code(204).send(null);
    },
  );

  app.patch(
    '/v1/workspaces/:workspaceId/statements/:id',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Ajustar as datas da fatura',
        description:
          'Ajusta o fechamento e o vencimento da fatura **só neste ciclo**, para quando o banco muda ' +
          'a data (domingo, feriado). Os dias do cartão e as outras faturas não mudam. Mandar uma ' +
          'das datas liga `custom_dates`, e a partir daí nenhum recálculo mexe nela; a data que não ' +
          'veio fica como está. `custom_dates: false`, sozinho, volta às datas calculadas pelos dias ' +
          'do cartão. O vencimento tem que ser depois do fechamento (`400 VALIDATION_ERROR`) e pode ' +
          'passar do fim do ciclo. Lançamentos que já existem não mudam de ciclo. Fatura de ciclo ' +
          'fechado dá `409 CYCLE_CLOSED`. Fatura já fechada com o valor real só aceita `due_date`: ' +
          '`closing_date` dá `422 BUSINESS_RULE` (`statement_closed`). Resposta no formato de ' +
          '`GET {ws}/cycles/{id}/statements`.',
        tags: ['statements'],
        params: WsIdParams,
        body: UpdateStatementBody,
        response: {
          200: Statement,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => updateStatement(tx, ws.id, req.params.id, req.body)),
  );

  app.post(
    '/v1/workspaces/:workspaceId/statements/:id/settle',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Marcar fatura como paga',
        description:
          'Registra o pagamento da fatura do cartão (o `pg` no checklist). `settled_amount_cents` é ' +
          'o total pago: substitui o que já havia, não soma, e o que faltar fica em ' +
          '`pending_cents`, com `status: "partial"`. Sem ele, paga o valor atual, o que também ' +
          'completa uma fatura paga em parte ou com compra depois do pagamento. `settled_at` é ' +
          'opcional (padrão: agora), e o corpo também. Fatura já quitada devolve `200` com o ' +
          'estado atual, sem mudança. Fatura de ciclo fechado dá `409 CYCLE_CLOSED`. ' +
          'Resposta no formato de `GET {ws}/cycles/{id}/statements`.',
        tags: ['statements'],
        params: WsIdParams,
        body: SettleStatementBody,
        response: {
          200: Statement,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) => settleStatement(tx, ws.id, req.params.id, req.body)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/statements/:id/settle',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Desfazer pagamento da fatura',
        description:
          'Desfaz o `pg` da fatura (marcou errado): `settled_at` e `settled_amount_cents` voltam ' +
          'a `null`, e o valor volta a contar como pendente no resumo. Fatura que não está paga ' +
          'devolve `200` sem mudança. Fatura de ciclo fechado dá `409 CYCLE_CLOSED`. Resposta no ' +
          'formato de `GET {ws}/cycles/{id}/statements`.',
        tags: ['statements'],
        params: WsIdParams,
        response: {
          200: Statement,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => unsettleStatement(tx, ws.id, req.params.id)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/statements/:id/close-preview',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'Prévia do fechamento da fatura',
        description:
          'O que mudaria ao fechar a fatura em `closed_on`: as compras posteriores, que são da próxima ' +
          'fatura (`leaving`), e as feitas até o dia mas lançadas na próxima (`entering`). Parcelas e ' +
          'recorrentes ficam de fora, porque a data deles não é a da compra. Nada é gravado. A data ' +
          'segue as regras de `POST {ws}/statements/{id}/close`.',
        tags: ['statements'],
        params: WsIdParams,
        querystring: ClosePreviewQuery,
        response: {
          200: StatementClosePreview,
          ...errorResponses(400, 401, 403, 404, 429),
        },
      },
    },
    (req) =>
      withWorkspace(req, ({ tx, ws }) =>
        previewStatementClose(tx, ws.id, req.params.id, req.query.closed_on),
      ),
  );

  app.post(
    '/v1/workspaces/:workspaceId/statements/:id/close',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Fechar a fatura com a data e o valor reais',
        description:
          'Grava quando e em quanto a fatura fechou de verdade. A partir daí `amount_cents` é o valor ' +
          'informado, em todas as contas do ciclo, e lançar mais uma compra só muda a diferença para ' +
          '`projected_cents`. Não marca a fatura como paga nem fecha o ciclo. Repetir corrige os dois. ' +
          '`closed_on` não pode ser no futuro, tem que ser antes do vencimento e depois do fechamento ' +
          'da fatura anterior (`400 VALIDATION_ERROR`). `move_transaction_ids` muda de fatura as ' +
          'compras escolhidas da prévia dessa data; qualquer outra dá `422 BUSINESS_RULE` ' +
          '(`transaction_not_movable`, com `transaction_ids`), e nada é gravado. Fatura de ciclo ' +
          'fechado dá `409 CYCLE_CLOSED`. Resposta no formato de `GET {ws}/cycles/{id}/statements`.',
        tags: ['statements'],
        params: WsIdParams,
        body: CloseStatementBody,
        response: {
          200: Statement,
          ...errorResponses(400, 401, 403, 404, 409, 422, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => closeStatement(tx, ws.id, req.params.id, req.body)),
  );

  app.delete(
    '/v1/workspaces/:workspaceId/statements/:id/close',
    {
      config: { minRole: 'editor' },
      schema: {
        summary: 'Reabrir a fatura',
        description:
          'Apaga a data e o valor reais: a fatura volta à soma dos lançamentos e ao fechamento ' +
          'previsto. O pagamento registrado e as compras que mudaram de fatura ficam como estão. ' +
          'Fatura que não foi fechada devolve `200` sem mudança. Fatura de ciclo fechado dá ' +
          '`409 CYCLE_CLOSED`. Resposta no formato de `GET {ws}/cycles/{id}/statements`.',
        tags: ['statements'],
        params: WsIdParams,
        response: {
          200: Statement,
          ...errorResponses(400, 401, 403, 404, 409, 429),
        },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws }) => reopenStatement(tx, ws.id, req.params.id)),
  );

  app.get(
    '/v1/workspaces/:workspaceId/due-items',
    {
      config: { minRole: 'viewer' },
      schema: {
        summary: 'O que vence',
        description:
          'Faturas, lançamentos e saldos com pessoas que ainda faltam, dos ciclos não fechados, com ' +
          'vencimento até `until`, incluindo os atrasados. É a mesma conta do lembrete diário: ' +
          '`overdue_count + today_count` é o número no ícone do app e não muda com `until`. Quem ' +
          'desligou `include_income` nas preferências de notificação não vê aqui o que tem a receber.',
        tags: ['cycles'],
        params: WsParams,
        querystring: DueItemsQuery,
        response: { 200: DueItems, ...errorResponses(400, 401, 404, 429) },
      },
    },
    (req) => withWorkspace(req, ({ tx, ws, userId }) => getDueItems(tx, ws.id, userId, req.query)),
  );

  done();
};
