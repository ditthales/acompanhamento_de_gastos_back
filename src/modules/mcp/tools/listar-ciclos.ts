import { z } from 'zod';
import { date, month, uuid } from '../../../lib/schemas.js';
import { CycleStatus } from '../../cycles/schemas.js';
import { listCycles } from '../../cycles/service.js';
import { defineTool } from '../tool.js';

export const listarCiclos = defineTool({
  name: 'listar_ciclos',
  title: 'Listar ciclos',
  description:
    'Lista os ciclos deste espaço, do mais novo para o mais antigo. Um ciclo é o período de controle ' +
    'das finanças: vai do dia do salário até a véspera do próximo. Use para saber que períodos existem, ' +
    'as datas de cada um e qual está aberto.',
  scope: 'finance:read',
  input: z.strictObject({
    status: CycleStatus.optional().describe(
      '`open`: o aberto, em uso. `planned`: ainda não começou. `closed`: encerrado. Sem ele, todos.',
    ),
    limit: z.int().min(1).max(50).default(12).describe('Quantos ciclos, de 1 a 50.'),
  }),
  output: z.object({
    cycles: z.array(
      z.object({
        id: uuid,
        label: z.string().describe('Nome do ciclo.'),
        reference_month: month,
        start_date: date,
        end_date: date.describe('Último dia, inclusive.'),
        status: CycleStatus,
      }),
    ),
  }),
  async run({ tx, ws }, { status, limit }) {
    const { items } = await listCycles(tx, ws.id, {
      limit,
      ...(status ? { status: [status] } : {}),
    });
    return {
      cycles: items.map(({ id, label, reference_month, start_date, end_date, status }) => ({
        id,
        label,
        reference_month,
        start_date,
        end_date,
        status,
      })),
    };
  },
});
