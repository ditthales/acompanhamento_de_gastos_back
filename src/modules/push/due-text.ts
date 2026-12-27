import { addDays, type IsoDate } from '../../lib/dates.js';
import type { DueItem } from '../cycles/due-items.js';

type Item = Pick<DueItem, 'item_kind' | 'label' | 'type' | 'due_date' | 'pending_cents'>;

/** Nomes citados num grupo. O resto vira "e mais N". */
const MAX_NAMES = 3;
const MAX_LABEL = 40;

const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
/** O `Intl` põe um espaço que não quebra depois de `R$`. */
const formatMoney = (cents: number) => money.format(cents / 100).replace(/\s/g, ' ');

/** Corta por caractere inteiro, para não partir um emoji. */
function shorten(label: string): string {
  const chars = [...label];
  return chars.length > MAX_LABEL
    ? `${chars
        .slice(0, MAX_LABEL - 1)
        .join('')
        .trimEnd()}…`
    : label;
}

/** Como o item é chamado. */
function nameOf({ item_kind, label }: Item): string {
  const name = shorten(label);
  switch (item_kind) {
    case 'statement':
      return `Fatura ${name}`;
    case 'payable':
      return `Pagamento a ${name}`;
    case 'receivable':
    case 'transaction':
      return name;
  }
}

function listNames(items: readonly Item[]): string {
  const names = items.map(nameOf);
  const shown = names.length > MAX_NAMES + 1 ? names.slice(0, MAX_NAMES) : names;
  const last = shown.length < names.length ? `mais ${names.length - shown.length}` : shown.pop()!;
  return `${shown.join(', ')} e ${last}`;
}

interface Line {
  title: string;
  detail?: string;
}

/** Contas ou valores a receber do mesmo dia. `past`: já venceram. */
function describe(items: readonly Item[], when: string, past: boolean, details: boolean): Line {
  const [first] = items as [Item, ...Item[]];
  const income = first.type === 'income';
  const n = items.length;

  if (details && n === 1) {
    const name = nameOf(first);
    const title = income
      ? `Receber ${first.item_kind === 'receivable' ? 'de ' : ''}${name}${past ? ': venceu' : ''} ${when}`
      : `${name} ${past ? 'venceu' : 'vence'} ${when}`;
    return { title, detail: formatMoney(first.pending_cents) };
  }

  let title: string;
  if (!income) {
    const verb = past ? ['venceu', 'venceram'] : ['vence', 'vencem'];
    title = n === 1 ? `1 conta ${verb[0]} ${when}` : `${n} contas ${verb[1]} ${when}`;
  } else if (past) {
    title =
      n === 1 ? `1 valor a receber venceu ${when}` : `${n} valores a receber venceram ${when}`;
  } else {
    title = `${n} ${n === 1 ? 'valor' : 'valores'} para receber ${when}`;
  }
  return details ? { title, detail: listNames(items) } : { title };
}

/**
 * O texto do lembrete do dia (BE-202), ou `undefined` se não há nada novo: só entra o que venceu ontem,
 * vence hoje ou vence em exatamente `daysBefore` dias. O primeiro assunto vira o título, e os outros, uma
 * linha cada. Sem `showDetails`, nenhum nome nem valor: o texto aparece com a tela bloqueada.
 */
export function dueText(
  items: readonly Item[],
  today: IsoDate,
  { daysBefore, showDetails }: { daysBefore: number; showDetails: boolean },
): { title: string; body?: string } | undefined {
  const days: [IsoDate, string][] = [
    [addDays(today, -1), 'ontem'],
    [today, 'hoje'],
  ];
  if (daysBefore > 0) {
    days.push([addDays(today, daysBefore), daysBefore === 1 ? 'amanhã' : `em ${daysBefore} dias`]);
  }

  const lines = days.flatMap(([date, when]) =>
    (['expense', 'income'] as const).flatMap((type) => {
      const group = items.filter((i) => i.due_date === date && i.type === type);
      return group.length ? [describe(group, when, date < today, showDetails)] : [];
    }),
  );
  const [first, ...rest] = lines;
  if (!first) return undefined;

  const body = [
    ...(first.detail ? [first.detail] : []),
    ...rest.map(({ title, detail }) => (detail ? `${title}: ${detail}` : title)),
  ].join('\n');
  return { title: first.title, ...(body ? { body } : {}) };
}
