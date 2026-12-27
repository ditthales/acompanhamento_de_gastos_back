import { z } from 'zod';
import { getCyclePeopleBalances } from '../../cycles/service.js';
import { balancesUntilCurrent } from '../../people/repository.js';
import { personBalances } from '../../people/service.js';
import {
  amount,
  cursorInput,
  cycleInput,
  Money,
  money,
  pageFields,
  paginate,
} from '../lib/fields.js';
import { peopleById, pickNamed, resolveCycle } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

const direction = z
  .enum(['person_owes_me', 'i_owe_person', 'settled'])
  .describe('Quem deve a quem. Diz o sinal do saldo em palavras.');

const directionOf = (cents: number): z.output<typeof direction> =>
  cents > 0 ? 'person_owes_me' : cents < 0 ? 'i_owe_person' : 'settled';

const inCycle = {
  owed: amount('O que ela me paga no ciclo: a parte dela no que eu paguei e receitas com ela.'),
  i_owe: amount('O que eu pago a ela no ciclo.'),
  received: amount('O que ela já me pagou.'),
  paid: amount('O que eu já paguei a ela.'),
  carried_in: amount('Veio de ciclos já fechados.'),
  carried_out: amount('Passou para o ciclo seguinte.'),
  balance: amount(
    'Tudo o que está em aberto no ciclo. Positivo: ela me deve. Negativo: eu devo. Para quanto ela vai ' +
      'pagar agora, use `expected`.',
  ),
  direction,
  agreed: Money.nullable().describe(
    'Quanto ela combinou pagar neste ciclo. `null`: nada combinado.',
  ),
  forecast_in: amount(
    'Previsto do ciclo anterior, por passar do combinado lá. Ainda não está em `balance`.',
  ),
  expected: amount(
    'O que se espera dela agora, com o previsto e o combinado. Negativo: o que eu devo pagar.',
  ),
  deferred: amount('Passa do combinado e fica para o próximo ciclo. Não foi recebido.'),
};

const toInCycle = (p: {
  owed_cents: number;
  i_owe_cents: number;
  received_cents: number;
  paid_cents: number;
  carried_in_cents: number;
  carried_out_cents: number;
  balance_cents: number;
  agreed_cents: number | null;
  forecast_in_cents: number;
  pending_cents: number;
  deferred_cents: number;
}) => ({
  owed: money(p.owed_cents),
  i_owe: money(p.i_owe_cents),
  received: money(p.received_cents),
  paid: money(p.paid_cents),
  carried_in: money(p.carried_in_cents),
  carried_out: money(p.carried_out_cents),
  balance: money(p.balance_cents),
  direction: directionOf(p.balance_cents),
  agreed: p.agreed_cents === null ? null : money(p.agreed_cents),
  forecast_in: money(p.forecast_in_cents),
  expected: money(p.pending_cents),
  deferred: money(p.deferred_cents),
});

export const saldosDePessoas = defineTool({
  name: 'saldos_de_pessoas',
  title: 'Saldos com pessoas',
  description:
    'Quem me deve, a quem eu devo e quanto. Sem argumentos: o saldo total de cada pessoa, somando todos ' +
    'os ciclos. Com `cycle`: como ficou cada pessoa naquele ciclo. Com `person`: o saldo dela ciclo a ' +
    'ciclo. Use para "quanto a Fulana me deve?", "quanto combinei com ela?" e "já acertei com o ' +
    'Beltrano este mês?". Para ver as compras divididas com alguém, use `buscar_lancamentos` com `person`.',
  scope: 'finance:read',
  usesPointOfView: true,
  input: z.strictObject({
    person: z.string().optional().describe('Nome da pessoa.'),
    cycle: cycleInput.optional(),
    cursor: cursorInput,
  }),
  output: z.object({
    people: z
      .array(
        z.object({
          name: z.string(),
          total_balance: amount(
            'Saldo em todos os ciclos, inclusive as parcelas futuras já lançadas nos planejados. ' +
              'Positivo: ela me deve. Negativo: eu devo.',
          ).optional(),
          balance_until_current: amount(
            'A parte do saldo até o ciclo aberto, sem as futuras.',
          ).optional(),
          direction: direction.optional(),
          cycles: z
            .array(z.object({ cycle: z.string(), ...inCycle }))
            .optional()
            .describe('Do mais recente para o mais antigo. Só com `cycle` ou `person`.'),
        }),
      )
      .describe('Sem o saldo total quando só `cycle` foi pedido.'),
    ...pageFields,
  }),
  async run(ctx, { person: wantedPerson, cycle: wantedCycle, cursor }) {
    const { tx, ws } = ctx;
    const untilCurrent = async () => {
      const balances = await balancesUntilCurrent(tx, ws.id);
      return (personId: string) => money(balances.get(personId) ?? 0);
    };
    const cycle = wantedCycle === undefined ? undefined : await resolveCycle(ctx, wantedCycle);

    if (wantedPerson !== undefined) {
      const people = [...(await peopleById(ctx)).values()].filter((p) => !p.is_self);
      const person = pickNamed('a pessoa', wantedPerson, people);
      const balances = await personBalances(tx, ws.id, person.id, {
        include_zero: cycle !== undefined,
      });
      const current = await untilCurrent();
      const cycles = balances.cycles.filter((c) => !cycle || c.cycle_id === cycle.id);
      const { page, paging } = paginate(cycles, cursor);
      return {
        people: [
          {
            name: person.name,
            total_balance: money(balances.total_balance_cents),
            balance_until_current: current(person.id),
            direction: directionOf(balances.total_balance_cents),
            cycles: page.map((c) => ({ cycle: c.label, ...toInCycle(c) })),
          },
        ],
        ...paging,
      };
    }

    if (cycle) {
      const { items } = await getCyclePeopleBalances(tx, ws.id, cycle.id);
      const { page, paging } = paginate(items, cursor);
      return {
        people: page.map((p) => ({
          name: p.name,
          cycles: [{ cycle: cycle.label, ...toInCycle(p) }],
        })),
        ...paging,
      };
    }

    // Arquivada com saldo ainda interessa; quem sou eu, não.
    const people = [...(await peopleById(ctx)).values()].filter(
      (p) => !p.is_self && (p.archived_at === null || p.balance_cents !== 0),
    );
    const current = await untilCurrent();
    const { page, paging } = paginate(people, cursor);
    return {
      people: page.map((p) => ({
        name: p.name,
        total_balance: money(p.balance_cents),
        balance_until_current: current(p.id),
        direction: directionOf(p.balance_cents),
      })),
      ...paging,
    };
  },
});
