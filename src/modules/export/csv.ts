import type { TransactionRow } from './repository.js';

/** Centavos no formato que a planilha em português lê como número: `-1234,56`. */
export function csvMoney(cents: number): string {
  const abs = Math.abs(cents);
  const value = `${Math.trunc(abs / 100)},${String(abs % 100).padStart(2, '0')}`;
  return cents < 0 ? `-${value}` : value;
}

/**
 * Texto de uma célula. Se começa como fórmula, ganha `'` na frente, para a planilha não executar.
 * Tabulação e quebra de linha no começo também contam: a planilha pode ignorá-las e ler o resto.
 */
export function csvText(text: string | null): string {
  if (!text) return '';
  const safe = /^[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
  return /[;"\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const csvDate = (date: string | null): string => (date ? date.split('-').reverse().join('/') : '');

const COLUMNS: [string, (t: TransactionRow) => string][] = [
  ['Ciclo', (t) => csvText(t.cycle)],
  ['Data', (t) => csvDate(t.occurred_on)],
  ['Tipo', (t) => (t.type === 'income' ? 'Receita' : 'Despesa')],
  ['Descrição', (t) => csvText(t.description)],
  ['Categoria', (t) => csvText(t.category)],
  ['Conta', (t) => csvText(t.account)],
  // "3 de 10", e não "3/10", que a planilha leria como data.
  ['Parcela', (t) => t.installment ?? ''],
  ['Valor', (t) => csvMoney(t.amount_cents)],
  ['Minha parte', (t) => csvMoney(t.my_amount_cents)],
  [
    'Parte dos outros',
    (t) =>
      csvText((t.shares ?? []).map((s) => `${s.name}: ${csvMoney(s.amount_cents)}`).join(' | ')),
  ],
  ['Pago por', (t) => csvText(t.paid_by)],
  ['Pessoa', (t) => csvText(t.counterparty)],
  ['Vencimento', (t) => csvDate(t.due_date)],
  ['Pago em', (t) => csvDate(t.settled_on)],
  ['Observações', (t) => csvText(t.notes)],
];

/** Com o BOM, o Excel reconhece o UTF-8 e mostra os acentos. */
export const CSV_HEADER = `\uFEFF${COLUMNS.map(([name]) => name).join(';')}\r\n`;

export const csvLine = (t: TransactionRow): string =>
  `${COLUMNS.map(([, cell]) => cell(t)).join(';')}\r\n`;
