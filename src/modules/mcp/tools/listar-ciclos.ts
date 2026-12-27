import { z } from 'zod';
import { CycleOut, cycleOut } from '../lib/cycle.js';
import { cursorInput, pageFields, paginate } from '../lib/fields.js';
import { allCycles } from '../lib/resolve.js';
import { defineTool } from '../tool.js';

export const listarCiclos = defineTool({
  name: 'listar_ciclos',
  title: 'Listar ciclos',
  description:
    'Lista os ciclos deste espaço, do mais novo para o mais antigo. Um ciclo é o período de controle ' +
    'das finanças: vai do dia do salário até a véspera do próximo. Use para saber que períodos existem, ' +
    'as datas de cada um e qual está aberto. Não traz valores: para saber como os próximos fecham, use ' +
    '`previsao_dos_ciclos`.',
  scope: 'finance:read',
  usesPointOfView: false,
  input: z.strictObject({
    status: z
      .enum(['planned', 'open', 'closed'])
      .optional()
      .describe('Só os ciclos neste estado. Sem ele, todos.'),
    cursor: cursorInput,
  }),
  output: z.object({ cycles: z.array(CycleOut), ...pageFields }),
  async run(ctx, { status, cursor }) {
    const cycles = await allCycles(ctx);
    const { page, paging } = paginate(
      cycles.filter((cycle) => status === undefined || cycle.status === status),
      cursor,
    );
    return { cycles: page.map(cycleOut), ...paging };
  },
});
