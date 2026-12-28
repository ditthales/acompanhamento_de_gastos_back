import { z } from 'zod';
import { getCycleSummaries } from '../../cycles/service.js';
import { CycleOut, cycleOut, outlookFields, outlookOut } from '../lib/cycle.js';
import { allCycles } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const previsaoDosCiclos = defineTool({
  name: 'previsao_dos_ciclos',
  title: 'Previsão dos ciclos',
  description:
    'O saldo projetado do ciclo aberto e dos próximos, já planejados, numa chamada só. Use para "como ' +
    'ficam os próximos meses?" e "em que mês volto para o azul?". Cada saldo é só daquele ciclo: a ' +
    'sobra ou a falta de um não entra no seguinte. Os planejados só têm o que já foi lançado ' +
    '(recorrentes, parcelas e compras futuras), então os mais distantes tendem a parecer melhores do ' +
    'que serão: avise isso ao responder. Para o detalhe de um deles, use `resumo_do_ciclo`.',
  scope: 'finance:read',
  usesPointOfView: true,
  input: z.strictObject({
    cycles: z
      .int()
      .min(1)
      .max(24)
      .default(6)
      .describe('Quantos ciclos, a contar do aberto (ou do primeiro planejado, se nenhum está).'),
  }),
  output: z.object({
    cycles: z
      .array(z.object({ cycle: CycleOut, ...outlookFields }))
      .describe('Do mais próximo para o mais distante. Vazio: não há ciclo aberto nem planejado.'),
    total_items: z
      .int()
      .describe('Quantos ciclos há ao todo do aberto em diante. Se for mais, peça com `cycles`.'),
  }),
  async run(ctx, { cycles: count }) {
    const { tx, ws } = ctx;
    const oldestFirst = (await allCycles(ctx)).reverse();
    const open = oldestFirst.findIndex((cycle) => cycle.status === 'open');
    const ahead = oldestFirst.slice(Math.max(open, 0)).filter((c) => c.status !== 'closed');
    const wanted = ahead.slice(0, count);
    const summaries = await getCycleSummaries(
      tx,
      ws.id,
      wanted.map((cycle) => cycle.id),
    );
    return {
      cycles: wanted.map((cycle, i) => ({ cycle: cycleOut(cycle), ...outlookOut(summaries[i]!) })),
      total_items: ahead.length,
    };
  },
});
