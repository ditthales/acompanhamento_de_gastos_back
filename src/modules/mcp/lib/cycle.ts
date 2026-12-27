import { z } from 'zod';
import type { CycleBody, CycleSummaryBody } from '../../cycles/schemas.js';
import { amount, isoDate, Money, money } from './fields.js';

/** O ciclo a que uma resposta se refere: o agente confere se é o que a pessoa pediu. */
export const CycleOut = z.object({
  id: z.string(),
  name: z.string(),
  month: z.string().describe('Mês em que o ciclo começa (`AAAA-MM`).'),
  start_date: isoDate,
  end_date: isoDate.describe('Último dia, inclusive.'),
  status: z
    .enum(['planned', 'open', 'closed'])
    .describe('`open`: o atual. `planned`: ainda não começou. `closed`: encerrado.'),
});

export const cycleOut = (cycle: CycleBody): z.output<typeof CycleOut> => ({
  id: cycle.id,
  name: cycle.label,
  month: cycle.reference_month.slice(0, 7),
  start_date: cycle.start_date,
  end_date: cycle.end_date,
  status: cycle.status,
});

/** Como um ciclo fecha: os mesmos números, com a mesma explicação, no resumo e na previsão. */
export const outlookFields = {
  projected_balance: amount(
    'O resultado do ciclo, o mesmo "Saldo projetado" da tela: use este para dizer se vai sobrar ou ' +
      'faltar. Negativo: falta dinheiro. É o saldo no banco, mais o que falta receber, menos o que ' +
      'falta pagar, já só com o combinado com cada pessoa.',
  ),
  bank_balance: Money.nullable().describe(
    'Quanto há no banco agora, já somado em `projected_balance`. `null`: a pessoa não informou, e o ' +
      'projetado não conta o que já entrou ou saiu.',
  ),
  pending_income: amount('Falta receber. De quem combinou um valor, só o combinado.'),
  pending_expense: amount('Falta pagar, já com o reservado dos orçamentos.'),
  deferred_income: amount(
    'Ficou para o próximo ciclo por passar do combinado. Não foi recebido e não conta neste ciclo.',
  ),
  budget_reserved: amount('O que ainda se pode gastar dos orçamentos. Já está em falta pagar.'),
};

export const outlookOut = (summary: CycleSummaryBody) => ({
  projected_balance: money(summary.projected_balance_cents),
  bank_balance: summary.bank_balance_cents === null ? null : money(summary.bank_balance_cents),
  pending_income: money(summary.pending_income_cents),
  pending_expense: money(summary.pending_expense_cents),
  deferred_income: money(summary.deferred_income_cents),
  budget_reserved: money(summary.budget_reserved_cents),
});
