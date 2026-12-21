// Cursor de paginação das listas ordenadas por `(data, created_at, id) DESC`: lançamentos
// (BE-070) e acertos (BE-100).
import type { IsoDate } from './dates.js';
import { ApiError } from './errors.js';
import { isValidDate } from './schemas.js';

/** Posição na ordenação `(data, created_at, id) DESC`: a última linha da página. */
export interface PageCursor {
  /** A data da ordenação (`occurred_on`, `settled_on`). */
  o: IsoDate;
  /** `created_at` com microssegundos (`YYYY-MM-DDTHH:MM:SS.ffffffZ`). */
  c: string;
  i: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** Cursor = `base64url(JSON.stringify({ o, c, i }))`. */
export function encodeCursor(c: PageCursor): string {
  return Buffer.from(JSON.stringify({ o: c.o, c: c.c, i: c.i })).toString('base64url');
}

/** Lê o cursor; malformado dá `400 VALIDATION_ERROR` (`field: 'cursor'`). */
export function decodeCursor(cursor: string): PageCursor {
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (
      typeof c.o === 'string' &&
      isValidDate(c.o) &&
      typeof c.c === 'string' &&
      TIMESTAMP.test(c.c) &&
      typeof c.i === 'string' &&
      UUID.test(c.i)
    ) {
      return { o: c.o, c: c.c, i: c.i };
    }
  } catch {
    // cai no erro abaixo
  }
  throw new ApiError(400, 'VALIDATION_ERROR', undefined, [
    { field: 'cursor', issue: 'invalid cursor' },
  ]);
}
