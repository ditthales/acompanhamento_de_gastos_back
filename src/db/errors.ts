import { ApiError, type ErrorCode } from '../lib/errors.js';

interface PgErrorLike {
  code?: unknown;
  constraint?: unknown;
  message?: unknown;
  detail?: unknown;
  table?: unknown;
}

function isPgError(e: unknown): e is PgErrorLike & Error {
  return e instanceof Error && typeof (e as PgErrorLike).code === 'string';
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** Índices/constraints únicos com `code` próprio: nome → [code, campo]. */
const UNIQUE: Record<string, [code: ErrorCode, field?: string]> = {
  accounts_name_per_ws: ['DUPLICATE_NAME', 'name'],
  people_name_per_ws: ['DUPLICATE_NAME', 'name'],
  goals_name_per_ws: ['DUPLICATE_NAME', 'name'],
  prepaid_cards_name_per_ws: ['DUPLICATE_NAME', 'name'],
  categories_code_per_ws: ['DUPLICATE_CODE', 'code'],
  cycles_one_open_per_ws: ['OPEN_CYCLE_EXISTS'],
  cycles_reference_month_per_ws: ['REFERENCE_MONTH_TAKEN', 'reference_month'],
  users_email_key: ['EMAIL_TAKEN', 'email'],
};

/**
 * Campo de uma violação de FK. Usa o `detail` do PostgreSQL quando há
 * (`Key (workspace_id, account_id)=(…) is not present…` → `account_id`); senão, o nome da FK
 * (`transactions_workspace_id_account_id_fkey` → `account_id`): o que vem depois de
 * `workspace_id_` (ou do nome da tabela) e antes de `_fkey`.
 */
export function fkField(e: PgErrorLike): string | undefined {
  const detail = str(e.detail);
  const columns = detail?.match(/^Key \(([^)]+)\)=/)?.[1];
  if (columns) return columns.split(',').at(-1)?.trim().replace(/^"|"$/g, '');

  const constraint = str(e.constraint);
  if (!constraint?.endsWith('_fkey')) return undefined;
  let name = constraint.slice(0, -'_fkey'.length);
  const ws = name.lastIndexOf('workspace_id_');
  if (ws >= 0) return name.slice(ws + 'workspace_id_'.length);
  const table = str(e.table);
  if (table && name.startsWith(`${table}_`)) name = name.slice(table.length + 1);
  return name || undefined;
}

/**
 * Traduz erros do PostgreSQL para `ApiError` (tabela em BE-005). Erros que não reconhece
 * voltam como vieram (viram `500 INTERNAL` no handler).
 */
export function translatePgError(e: unknown): unknown {
  if (e instanceof ApiError || !isPgError(e)) return e;
  const constraint = str(e.constraint);
  switch (e.code) {
    case '23505': {
      const mapped = constraint ? UNIQUE[constraint] : undefined;
      if (mapped) {
        const [code, field] = mapped;
        return new ApiError(409, code, undefined, field ? [{ field, issue: 'taken' }] : undefined);
      }
      if (constraint?.endsWith('_pkey')) {
        return new ApiError(409, 'DUPLICATE_ID', undefined, [{ field: 'id', issue: 'taken' }]);
      }
      return new ApiError(409, 'CONFLICT');
    }
    case '23P01':
      return new ApiError(409, 'CYCLE_OVERLAP');
    case '23503': {
      const field = fkField(e);
      return new ApiError(422, 'INVALID_REFERENCE', undefined, [
        field ? { field, issue: 'not_found' } : { issue: 'not_found' },
      ]);
    }
    case '23514':
      return new ApiError(422, 'BUSINESS_RULE', undefined, [
        { issue: constraint ?? 'check_violation' },
      ]);
    case '42501':
      return new ApiError(403, 'FORBIDDEN');
    case '57014':
      return new ApiError(503, 'TIMEOUT');
    case 'P0001':
      // Gatilho de ciclo fechado (BE-064): RAISE EXCEPTION 'CYCLE_CLOSED'.
      if (e.message === 'CYCLE_CLOSED') return new ApiError(409, 'CYCLE_CLOSED');
      return e;
    default:
      return e;
  }
}
