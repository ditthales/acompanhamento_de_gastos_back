import { z } from 'zod';

/**
 * Peças reutilizáveis dos schemas de entrada (BE-005). Todo corpo usa `z.strictObject({...})`,
 * para recusar campo desconhecido com `400 VALIDATION_ERROR`.
 */

/** Mensagem de tipo errado; campo ausente vira `required` (como no catálogo do BE-005). */
const typeError = (message: string) => ({
  error: (issue: { input?: unknown }) => (issue.input === undefined ? 'required' : message),
});

export const uuid = z.uuid(typeError('must be a UUID'));

/** Valor em centavos: inteiro, nunca float. Negativo permitido (estorno/crédito). */
export const cents = z.number(typeError('must be an integer')).int('must be an integer');

/** Parâmetros de toda rota sob `/v1/workspaces/:workspaceId` (BE-007). */
export const WsParams = z.strictObject({ workspaceId: uuid });

/** Parâmetros de rota `{ws}/<recurso>/:id`. */
export const WsIdParams = WsParams.extend({ id: uuid });

/** Centavos maiores que zero. */
export const positiveCents = cents.positive('must be greater than 0');

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `true` se `s` for `YYYY-MM-DD` e uma data que existe no calendário. */
export function isValidDate(s: string): boolean {
  const m = DATE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Data `YYYY-MM-DD` válida (rejeita `2026-02-30`). */
export const date = z
  .string(typeError('must be a date (YYYY-MM-DD)'))
  .refine(isValidDate, 'must be a date (YYYY-MM-DD)');

/** Mês de referência: data cujo dia é 01 (`2026-12-01`). */
export const month = date.refine((s) => s.endsWith('-01'), 'must be the first day of a month');

/** Cor `#RRGGBB`. */
export const color = z
  .string(typeError('must be a color (#RRGGBB)'))
  .regex(/^#[0-9A-Fa-f]{6}$/, 'must be a color (#RRGGBB)');

/** Booleano na query string: só `'true'` ou `'false'`. */
export const boolQuery = z
  .enum(['true', 'false'], typeError("must be 'true' or 'false'"))
  .transform((v) => v === 'true');

/** Parâmetro de query que aceita um valor (`?x=a`) ou vários (`?x=a&x=b`); sempre vira lista. */
export const multi = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(schema));
