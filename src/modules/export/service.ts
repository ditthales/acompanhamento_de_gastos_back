// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { CSV_HEADER, csvLine } from './csv.js';
import {
  EXPORTED_TABLES,
  findExportHeader,
  readTable,
  readTransactions,
  type ExportHeader,
} from './repository.js';
import type { ExportFormat } from './schemas.js';

/** Versão do formato do JSON. Sobe quando uma mudança quebraria quem lê o arquivo. */
export const SCHEMA_VERSION = 1;

async function* jsonChunks(tx: Tx, workspaceId: string, header: ExportHeader) {
  const exportedAt = header.exported_at.toISOString();
  yield `{"schema_version":${SCHEMA_VERSION},"exported_at":"${exportedAt}","workspace":${header.workspace}`;
  for (const table of EXPORTED_TABLES) {
    yield `,\n"${table}":[`;
    let separator = '\n';
    for await (const rows of readTable(tx, table, workspaceId)) {
      yield separator + rows.map((r) => r.row).join(',\n');
      separator = ',\n';
    }
    yield ']';
  }
  yield '}\n';
}

async function* csvChunks(tx: Tx, workspaceId: string) {
  yield CSV_HEADER;
  for await (const rows of readTransactions(tx, workspaceId)) yield rows.map(csvLine).join('');
}

/** `gastos-casa-2026-12-22.csv`: só letras sem acento, números e hífens, que valem em qualquer sistema. */
export function exportFilename(name: string, today: string, format: ExportFormat): string {
  const slug = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-|-$/g, '');
  return `gastos-${slug || 'espaco'}-${today}.${format}`;
}

/**
 * `GET {ws}/export` (BE-149): nome do arquivo e o conteúdo em partes, lidas do banco à medida que são
 * consumidas. Precisa de uma transação `snapshot`, para o arquivo inteiro ser do mesmo instante.
 */
export async function exportWorkspace(tx: Tx, workspaceId: string, format: ExportFormat) {
  const header = await findExportHeader(tx, workspaceId);
  return {
    filename: exportFilename(header.name, header.today, format),
    chunks: format === 'csv' ? csvChunks(tx, workspaceId) : jsonChunks(tx, workspaceId, header),
  };
}
