// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { z } from 'zod';
import type { Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import { listAuditRows, type AuditCursor, type AuditRow } from './repository.js';
import type { AuditEventBody, AuditLogBody, ListAuditLogInput } from './schemas.js';

const Cursor = z.strictObject({
  at: z.iso.datetime({ precision: 6 }),
  request: z.string().max(64),
});

const encodeCursor = (cursor: AuditCursor) =>
  Buffer.from(JSON.stringify(cursor)).toString('base64url');

function decodeCursor(text: string): AuditCursor {
  try {
    return Cursor.parse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
  } catch {
    throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
      { field: 'cursor', issue: 'invalid cursor' },
    ]);
  }
}

const positionOf = (row: AuditRow): AuditCursor => ({
  at: row.at_text,
  request: row.request_id ?? '',
});

/** `GET {ws}/audit-log` (BE-170): uma página de eventos, cada um com as alterações da requisição. */
export async function listAuditLog(
  tx: Tx,
  workspaceId: string,
  query: ListAuditLogInput,
): Promise<AuditLogBody> {
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  // Um evento a mais diz se há próxima página.
  const rows = await listAuditRows(tx, workspaceId, query, query.limit + 1, after);

  const events = new Map<string, { position: AuditCursor; event: AuditEventBody }>();
  for (const row of rows) {
    const position = positionOf(row);
    const key = encodeCursor(position);
    let entry = events.get(key);
    if (!entry) {
      entry = { position, event: toEvent(row) };
      events.set(key, entry);
    }
    const { id, table, row_id, action, item, before, after } = row;
    entry.event.changes.push({ id, table, row_id, action, item, before, after });
  }

  const page = [...events.values()];
  const last = page.length > query.limit ? page[query.limit - 1] : undefined;
  return {
    items: page.slice(0, query.limit).map(({ event }) => event),
    next_cursor: last ? encodeCursor(last.position) : null,
  };
}

const toEvent = (row: AuditRow): AuditEventBody => ({
  at: row.at.toISOString(),
  source: row.source,
  user: row.user_id ? { id: row.user_id, name: row.user_name } : null,
  agent: row.grant_id ? { id: row.grant_id, name: row.grant_name } : null,
  request_id: row.request_id,
  changes: [],
});
