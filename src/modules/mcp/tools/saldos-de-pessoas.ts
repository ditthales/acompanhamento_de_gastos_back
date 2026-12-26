import { z } from 'zod';
import { getCyclePeopleBalances } from '../../cycles/service.js';
import { personBalances } from '../../people/service.js';
import { amount, cursorInput, cycleInput, money, pageFields, paginate } from '../lib/fields.js';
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
  balance: amount('Saldo do ciclo. Positivo: ela me deve. Negativo: eu devo.'),
  direction,
};

const toInCycle = (p: {
  owed_cents: number;
  i_owe_cents: number;
  received_cents: number;
  paid_cents: number;
  carried_in_cents: number;
  carried_out_cents: number;
  balance_cents: number;
}) => ({
  owed: money(p.owed_cents),
  i_owe: money(p.i_owe_cents),
  received: money(p.received_cents),
  paid: money(p.paid_cents),
  carried_in: money(p.carried_in_cents),
  carried_out: money(p.carried_out_cents),
  balance: money(p.balance_cents),
  direction: directionOf(p.balance_cents),
});

export const saldosDePessoas = defineTool({
  name: 'saldos_de_pessoas',
  title: 'Saldos com pessoas',
  description:
    'Quem me deve, a quem eu devo e quanto. Sem argumentos: o saldo total de cada pessoa, somando todos ' +
    'os ciclos. Com `cycle`: como ficou cada pessoa naquele ciclo. Com `person`: o saldo dela ciclo a ' +
    'ciclo. Use para "quanto a Fulana me deve?" e "já acertei com o Beltrano este mês?". Para ver as ' +
    'compras divididas com alguém, use `buscar_lancamentos` com `person`.',
  scope: 'finance:read',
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
            'Saldo em todos os ciclos. Positivo: ela me deve. Negativo: eu devo.',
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
    const cycle = wantedCycle === undefined ? undefined : await resolveCycle(ctx, wantedCycle);

    if (wantedPerson !== undefined) {
      const people = [...(await peopleById(ctx)).values()].filter((p) => !p.is_self);
      const person = pickNamed('a pessoa', wantedPerson, people);
      const balances = await personBalances(tx, ws.id, person.id, {
        include_zero: cycle !== undefined,
      });
      const cycles = balances.cycles.filter((c) => !cycle || c.cycle_id === cycle.id);
      const { page, paging } = paginate(cycles, cursor);
      return {
        people: [
          {
            name: person.name,
            total_balance: money(balances.total_balance_cents),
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
    const { page, paging } = paginate(people, cursor);
    return {
      people: page.map((p) => ({
        name: p.name,
        total_balance: money(p.balance_cents),
        direction: directionOf(p.balance_cents),
      })),
      ...paging,
    };
  },
});
