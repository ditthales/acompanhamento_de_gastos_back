// Monta o `SET` de um `UPDATE` parcial (`PATCH`): só as colunas enviadas mudam (BE-025).

/** Nome de coluna aceito em `buildPatch`: minúsculas, dígitos e `_`, como no DDL. */
const COLUMN = /^[a-z_][a-z0-9_]*$/;

export interface Patch {
  /** `col_a = $3, col_b = $4`, pronto para `UPDATE t SET ${set} WHERE …`. */
  set: string;
  /** Valores na ordem dos placeholders do `set`. */
  values: unknown[];
}

/**
 * `PATCH` parcial: recebe `{ coluna: valor }` e devolve o trecho do `SET` com placeholders a
 * partir de `$firstParam` (os anteriores ficam para o `WHERE`). Campos `undefined` (ausentes no
 * corpo) ficam de fora; `null` explícito entra e apaga a coluna (convenção da API). Devolve
 * `undefined` quando nada foi enviado: o chamador lê o registro atual em vez de rodar o `UPDATE`.
 *
 * As chaves viram SQL: passe só nomes de coluna fixos no código, nunca chaves vindas do cliente.
 * Os schemas `z.strictObject` dos `PATCH` garantem isso, e o nome é conferido aqui também.
 */
export function buildPatch(fields: Record<string, unknown>, firstParam: number): Patch | undefined {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [column, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (!COLUMN.test(column)) throw new Error(`buildPatch: nome de coluna inválido: ${column}`);
    values.push(value);
    sets.push(`${column} = $${firstParam + values.length - 1}`);
  }
  return sets.length ? { set: sets.join(', '), values } : undefined;
}
