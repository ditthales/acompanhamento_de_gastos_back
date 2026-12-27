import { describe, expect, it } from 'vitest';
import { dueText } from '../../src/modules/push/due-text.js';

const TODAY = '2026-12-31';
const YESTERDAY = '2026-12-30';
const TOMORROW = '2027-01-01';

type Item = Parameters<typeof dueText>[0][number];
const item = (label: string, due_date: string, rest: Partial<Item> = {}): Item => ({
  item_kind: 'transaction',
  label,
  type: 'expense',
  due_date,
  pending_cents: 120_000,
  ...rest,
});
const card = (due: string, cents = 85_000) =>
  item('Cartão Azul', due, { item_kind: 'statement', pending_cents: cents });
const fromBia = (due: string) =>
  item('Bia', due, { item_kind: 'receivable', type: 'income', pending_cents: 20_000 });
const toBia = (due: string) => item('Bia', due, { item_kind: 'payable' });
const salary = (due: string) => item('Salário', due, { type: 'income', pending_cents: 500_000 });

const text = (items: Item[], showDetails = false, daysBefore = 1) =>
  dueText(items, TODAY, { daysBefore, showDetails });

describe('dueText (BE-202)', () => {
  it.each<[string, Item[], string]>([
    ['uma hoje', [item('Aluguel', TODAY)], '1 conta vence hoje'],
    ['várias hoje', [item('A', TODAY), card(TODAY), toBia(TODAY)], '3 contas vencem hoje'],
    ['amanhã', [card(TOMORROW)], '1 conta vence amanhã'],
    ['ontem', [item('Internet', YESTERDAY)], '1 conta venceu ontem'],
    ['várias ontem', [item('A', YESTERDAY), item('B', YESTERDAY)], '2 contas venceram ontem'],
    ['a receber', [fromBia(TODAY)], '1 valor para receber hoje'],
    ['vários a receber', [fromBia(TODAY), salary(TODAY)], '2 valores para receber hoje'],
    ['a receber ontem', [fromBia(YESTERDAY)], '1 valor a receber venceu ontem'],
    [
      'vários a receber ontem',
      [fromBia(YESTERDAY), salary(YESTERDAY)],
      '2 valores a receber venceram ontem',
    ],
  ])('sem detalhes, %s: nem nome nem valor', (_case, items, title) => {
    expect(text(items)).toEqual({ title });
  });

  it.each<[string, Item[], string, string]>([
    ['conta', [item('Aluguel', TODAY)], 'Aluguel vence hoje', 'R$ 1.200,00'],
    ['fatura', [card(TOMORROW)], 'Fatura Cartão Azul vence amanhã', 'R$ 850,00'],
    [
      'ontem',
      [item('Internet', YESTERDAY, { pending_cents: 9_990 })],
      'Internet venceu ontem',
      'R$ 99,90',
    ],
    ['de uma pessoa', [fromBia(TODAY)], 'Receber de Bia hoje', 'R$ 200,00'],
    ['receita', [salary(TODAY)], 'Receber Salário hoje', 'R$ 5.000,00'],
    ['de uma pessoa, ontem', [fromBia(YESTERDAY)], 'Receber de Bia: venceu ontem', 'R$ 200,00'],
    ['a uma pessoa', [toBia(TODAY)], 'Pagamento a Bia vence hoje', 'R$ 1.200,00'],
    [
      'várias',
      [item('Aluguel', TODAY), item('Internet', TODAY), card(TODAY)],
      '3 contas vencem hoje',
      'Aluguel, Internet e Fatura Cartão Azul',
    ],
    [
      'muitas',
      ['A', 'B', 'C', 'D', 'E'].map((l) => item(l, TODAY)),
      '5 contas vencem hoje',
      'A, B, C e mais 2',
    ],
  ])('com detalhes, %s', (_case, items, title, body) => {
    expect(text(items, true)).toEqual({ title, body });
  });

  it('junta tudo numa só, na ordem ontem, hoje, próximos dias', () => {
    const items = [card(TOMORROW), fromBia(TODAY), item('Aluguel', TODAY), item('Luz', YESTERDAY)];
    expect(text(items)).toEqual({
      title: '1 conta venceu ontem',
      body: '1 conta vence hoje\n1 valor para receber hoje\n1 conta vence amanhã',
    });
    expect(text(items, true)).toEqual({
      title: 'Luz venceu ontem',
      body:
        'R$ 1.200,00\nAluguel vence hoje: R$ 1.200,00\nReceber de Bia hoje: R$ 200,00\n' +
        'Fatura Cartão Azul vence amanhã: R$ 850,00',
    });
  });

  it('só avisa do dia exato: nada do que está atrasado há mais tempo, nem do meio do caminho', () => {
    expect(text([item('A', '2026-12-29'), card('2027-01-02')])).toBeUndefined();
    expect(text([card(TOMORROW), card('2027-01-03')], false, 3)).toEqual({
      title: '1 conta vence em 3 dias',
    });
    expect(text([card(TOMORROW)], false, 0)).toBeUndefined();
    expect(text([item('A', TODAY)], false, 0)).toEqual({ title: '1 conta vence hoje' });
  });

  it('corta nome comprido', () => {
    const { title } = text([item('🏠'.repeat(200), TODAY)], true)!;
    expect(title).toBe(`${'🏠'.repeat(39)}… vence hoje`);
  });
});
