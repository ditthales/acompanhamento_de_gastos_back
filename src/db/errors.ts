import { ApiError } from '../lib/errors.js';

interface PgErrorLike {
  code?: unknown;
  constraint?: unknown;
  message?: unknown;
}

function isPgError(e: unknown): e is PgErrorLike & Error {
  return e instanceof Error && typeof (e as PgErrorLike).code === 'string';
}

/**
 * Traduz erros do PostgreSQL para `ApiError`. Erros que não reconhece voltam como vieram
 * (viram `500 INTERNAL` no handler).
 *
 * BE-004 cobre só o `statement_timeout` (`57014` → `503 TIMEOUT`), que o próprio `withUserTx`
 * provoca. TODO(BE-005): 23505, 23P01, 23503, 23514, 42501 e P0001/CYCLE_CLOSED.
 */
export function translatePgError(e: unknown): unknown {
  if (e instanceof ApiError || !isPgError(e)) return e;
  switch (e.code) {
    case '57014':
      return new ApiError(503, 'TIMEOUT');
    default:
      return e;
  }
}
