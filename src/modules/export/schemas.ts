// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';
import { EXPORTED_TABLES } from './repository.js';

export const ExportQuery = z.strictObject({
  format: z
    .enum(['json', 'csv'], { error: 'must be one of: json, csv' })
    .default('json')
    .describe('`json`: tudo do espaço. `csv`: só os lançamentos, para abrir em planilha.'),
});

export type ExportFormat = z.output<typeof ExportQuery>['format'];

const Row = z.record(z.string(), z.unknown());

/** Só para o OpenAPI: o arquivo sai em partes, direto do banco. */
export const WorkspaceExport = z
  .object({
    schema_version: z.number().int().describe('Versão do formato deste arquivo.'),
    exported_at: z.iso.datetime({ offset: true }),
    workspace: Row,
    ...(Object.fromEntries(EXPORTED_TABLES.map((table) => [table, z.array(Row)])) as Record<
      (typeof EXPORTED_TABLES)[number],
      z.ZodArray<typeof Row>
    >),
  })
  .meta({
    id: 'WorkspaceExport',
    description:
      'Todos os registros do espaço, um array por tabela, com os nomes das colunas do banco. Inclui ' +
      'arquivados (`archived_at`) e excluídos (`deleted_at`). Valores em centavos.',
  });
