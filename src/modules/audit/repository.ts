// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { AUDITED_TABLES, ListAuditLogInput } from './schemas.js';

/** Posição na ordenação dos eventos. */
export interface AuditCursor {
  /** `at` com microssegundos. */
  at: string;
  /** `''` se o evento não veio de uma requisição. */
  request: string;
}

/** Uma alteração, com os dados do evento a que pertence. */
export interface AuditRow {
  id: number;
  at: Date;
  at_text: string;
  source: 'app' | 'agent' | 'system';
  user_id: string | null;
  user_name: string | null;
  grant_id: string | null;
  grant_name: string | null;
  request_id: string | null;
  table: (typeof AUDITED_TABLES)[number];
  row_id: string;
  action: 'INSERT' | 'UPDATE' | 'DELETE';
  item: Record<string, unknown>;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/**
 * As alterações de até `limit` eventos, do mais novo ao mais antigo. Um evento é uma transação, que tem um
 * `at` só; o `request_id` separa duas que tenham começado no mesmo microssegundo. Os filtros valem para
 * cada alteração.
 */
export async function listAuditRows(
  tx: Tx,
  workspaceId: string,
  query: ListAuditLogInput,
  limit: number,
  cursor?: AuditCursor,
): Promise<AuditRow[]> {
  const { rows } = await tx.query<AuditRow>(
    `WITH me AS (SELECT timezone AS tz FROM users WHERE id = current_app_user()),
     matching AS NOT MATERIALIZED (
       SELECT * FROM audit_log
        WHERE workspace_id = $1
          AND ($2::text[] IS NULL OR table_name = ANY ($2::text[]))
          AND ($3::uuid IS NULL OR row_id = $3::uuid)
          AND ($4::text IS NULL OR source = $4::text)
          AND ($5::uuid IS NULL OR user_id = $5::uuid)
          AND ($6::date IS NULL OR at >= $6::date::timestamp AT TIME ZONE (SELECT tz FROM me))
          AND ($7::date IS NULL OR at < ($7::date + 1)::timestamp AT TIME ZONE (SELECT tz FROM me))
     ),
     page AS (
       SELECT at, COALESCE(request_id, '') AS request
         FROM matching
        WHERE $8::timestamptz IS NULL
           OR (at, COALESCE(request_id, '')) < ($8::timestamptz, $9::text)
        GROUP BY 1, 2
        ORDER BY 1 DESC, 2 DESC
        LIMIT $10
     )
     SELECT a.id, a.at,
            to_char(a.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_text,
            a.source, a.user_id, u.display_name AS user_name, a.grant_id, a.grant_name, a.request_id,
            a.table_name AS "table", a.row_id, a.action, a.item, a.before, a.after
       FROM page p
       JOIN matching a ON a.at = p.at AND COALESCE(a.request_id, '') = p.request
       LEFT JOIN users u ON u.id = a.user_id
      ORDER BY p.at DESC, p.request DESC, a.id`,
    [
      workspaceId,
      query.table ?? null,
      query.row_id ?? null,
      query.source ?? null,
      query.user_id ?? null,
      query.from ?? null,
      query.to ?? null,
      cursor?.at ?? null,
      cursor?.request ?? null,
      limit,
    ],
  );
  return rows;
}
