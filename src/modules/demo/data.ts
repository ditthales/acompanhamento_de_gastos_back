// Os dados da conta de demonstração (BE-192). Tudo inventado, e fixo: nada de sorteio.
//
// `day` é sempre "quantos dias depois do início do ciclo". No atual, hoje é o dia 14, 15, 16 ou 17:
// compra feita vai até o 14, e conta que ainda vence começa no 18.
//
// Compra no cartão cai na fatura que a regra do app escolher (D-016). O Azul fecha no dia 2 e o Verde
// no 13, então o que vem depois entra no ciclo seguinte. Nos ciclos fechados esses dias mudam um pouco
// com o tamanho do mês: evite o Azul antes do dia 6 e o Verde entre 10 e 16.

export const DEMO_EMAIL = 'demo@tudoacertado.com.br';
export const DEMO_NAME = 'Marina';
export const DEMO_WORKSPACE = 'Minhas finanças';

export const PEOPLE = ['Rafael', 'Bruna', 'Otávio'] as const;
export type Person = (typeof PEOPLE)[number];

export const ACCOUNTS = [
  { name: 'Conta corrente', kind: 'checking', color: '#45818E' },
  { name: 'Cartão Azul', kind: 'credit_card', color: '#3D85C6', closes: 2, due: 9 },
  { name: 'Cartão Verde', kind: 'credit_card', color: '#6AA84F', closes: 13, due: 20 },
] as const;
export type Account = (typeof ACCOUNTS)[number]['name'];

/** Regra de divisão com o Rafael, metade de cada um. */
export const SPLIT_RULE = 'Casa meio a meio';

/** Código das categorias padrão (`create_workspace`). */
type Category = 'A' | 'H' | 'S' | 'P' | 'L' | 'T' | 'CF' | 'AM' | 'CA' | 'SAL' | 'RE';

export const RECURRING: {
  description: string;
  cents: number;
  day: number;
  category: Category;
  account: Account;
  type?: 'income';
  split?: true;
  /** Valor ajustado só no ciclo atual (D-022). */
  currentCents?: number;
}[] = [
  {
    description: 'Salário',
    cents: 620000,
    day: 0,
    category: 'SAL',
    account: 'Conta corrente',
    type: 'income',
  },
  {
    description: 'Aluguel',
    cents: 190000,
    day: 5,
    category: 'H',
    account: 'Conta corrente',
    split: true,
  },
  {
    description: 'Energia',
    cents: 18000,
    day: 10,
    category: 'H',
    account: 'Conta corrente',
    split: true,
    currentCents: 21240,
  },
  {
    description: 'Internet',
    cents: 11000,
    day: 12,
    category: 'H',
    account: 'Conta corrente',
    split: true,
  },
  { description: 'Academia', cents: 9900, day: 18, category: 'S', account: 'Conta corrente' },
  { description: 'Streaming', cents: 4490, day: 3, category: 'A', account: 'Cartão Azul' },
];

export const INSTALLMENTS: {
  description: string;
  cents: number;
  /** Parcela do ciclo atual e total. */
  current: number;
  count: number;
  category?: Category;
  account?: Account;
  split?: true;
  /** Fora do cartão: com quem é, o dia, e se sou eu que recebo. */
  person?: Person;
  day?: number;
  type?: 'income';
}[] = [
  {
    description: 'Notebook',
    cents: 28990,
    current: 4,
    count: 12,
    category: 'P',
    account: 'Cartão Azul',
  },
  {
    description: 'Geladeira',
    cents: 21500,
    current: 8,
    count: 10,
    category: 'H',
    account: 'Cartão Verde',
    split: true,
  },
  {
    description: 'Bicicleta',
    cents: 12000,
    current: 2,
    count: 10,
    category: 'CA',
    person: 'Otávio',
    day: 12,
  },
  {
    description: 'Empréstimo',
    cents: 15000,
    current: 3,
    count: 8,
    person: 'Bruna',
    day: 8,
    type: 'income',
  },
];

/** No ciclo atual: Mercado perto do limite, Comer fora acima, Transporte folgado e Lazer encerrado. */
export const BUDGETS: { category: Category; cents: number; closedInCurrent?: true }[] = [
  { category: 'AM', cents: 90000 },
  { category: 'CF', cents: 40000 },
  { category: 'T', cents: 30000 },
  { category: 'L', cents: 25000, closedInCurrent: true },
];

export const GOALS: {
  name: string;
  target: number;
  initial: number;
  monthly: number;
  color: string;
  /** Já aportada no ciclo atual. */
  doneInCurrent?: true;
}[] = [
  {
    name: 'Emergência',
    target: 1500000,
    initial: 400000,
    monthly: 25000,
    color: '#6AA84F',
    doneInCurrent: true,
  },
  { name: 'Viagem', target: 600000, initial: 210000, monthly: 30000, color: '#3D85C6' },
];

/**
 * Cartão pré-pago (BE-204). Aqui `daysAgo` conta de hoje para trás, porque o cartão não segue o ciclo. A
 * recarga caiu há 12 dias e se repete no mesmo dia do mês.
 */
export const PREPAID = {
  name: 'Vale-refeição',
  color: '#E69138',
  topup: 80000,
  topupDaysAgo: 12,
  opening: { cents: 9640, daysAgo: 20 },
  spends: [
    { description: 'Almoço', cents: 3890, daysAgo: 18 },
    { description: 'Padaria', cents: 2150, daysAgo: 14 },
    { description: 'Almoço', cents: 4280, daysAgo: 11 },
    { description: 'Restaurante por quilo', cents: 5160, daysAgo: 8 },
    { description: 'Almoço com o time', cents: 7240, daysAgo: 5 },
    { description: 'Cafeteria', cents: 1890, daysAgo: 3 },
    { description: 'Almoço', cents: 3990, daysAgo: 1 },
  ],
};

/** O Rafael já pagou uma parte do ciclo atual e combinou pagar menos do que deve (D-029). */
export const RAFAEL_IN_CURRENT = { paid: 70000, paidOnDay: 13, agreed: 120000 };

/** O que há no banco no ciclo atual (BE-194). */
export const BANK_BALANCE_CENTS = 184000;

export interface Entry {
  day: number;
  description: string;
  /** Negativo: estorno. */
  cents: number;
  category: Category;
  /** Conta, ou `Rafael` quando foi ele que pagou. */
  from: Account | 'Rafael';
  type?: 'income';
  /** `true`: pela regra da casa. Número: só esta parte é do Rafael. */
  split?: true | number;
  /** Ainda por pagar ou receber, neste dia. */
  dueOnDay?: number;
}

const bank = 'Conta corrente';
const blue = 'Cartão Azul';
const green = 'Cartão Verde';

/** Lançamentos avulsos por ciclo: os 3 fechados, o atual e os planejados que têm algum. */
export const ENTRIES: Entry[][] = [
  [
    { day: 1, description: 'Feira', cents: 7860, category: 'AM', from: bank },
    { day: 2, description: 'Recarga do bilhete', cents: 8000, category: 'T', from: bank },
    { day: 3, description: 'Supermercado', cents: 39640, category: 'AM', from: green, split: true },
    { day: 4, description: 'Padaria', cents: 2850, category: 'AM', from: bank },
    { day: 6, description: 'Restaurante japonês', cents: 14800, category: 'CF', from: green },
    { day: 7, description: 'Remédios', cents: 5630, category: 'S', from: bank },
    { day: 8, description: 'Ingressos do teatro', cents: 11000, category: 'L', from: green },
    { day: 9, description: 'Almoço no trabalho', cents: 3890, category: 'CF', from: bank },
    { day: 11, description: 'Supermercado', cents: 23470, category: 'AM', from: bank },
    { day: 13, description: 'Corrida de aplicativo', cents: 2640, category: 'T', from: blue },
    { day: 15, description: 'Tênis', cents: 25990, category: 'CA', from: blue },
    {
      day: 17,
      description: 'Jantar com o Rafael',
      cents: 16000,
      category: 'CF',
      from: 'Rafael',
      split: 8000,
    },
    { day: 19, description: 'Supermercado', cents: 34215, category: 'AM', from: blue, split: true },
    { day: 21, description: 'Curso de fotografia', cents: 18000, category: 'P', from: green },
    {
      day: 23,
      description: 'Venda da câmera antiga',
      cents: 65000,
      category: 'RE',
      from: bank,
      type: 'income',
    },
    { day: 25, description: 'Cafeteria', cents: 2790, category: 'CF', from: bank },
    { day: 26, description: 'Feira', cents: 6420, category: 'AM', from: bank },
  ],
  [
    { day: 1, description: 'Recarga do bilhete', cents: 8000, category: 'T', from: bank },
    { day: 2, description: 'Supermercado', cents: 41280, category: 'AM', from: green, split: true },
    { day: 4, description: 'Feira', cents: 8130, category: 'AM', from: bank },
    { day: 5, description: 'Cinema', cents: 6400, category: 'L', from: green },
    { day: 6, description: 'Dentista', cents: 22000, category: 'S', from: bank },
    { day: 8, description: 'Hamburgueria', cents: 8260, category: 'CF', from: green },
    { day: 9, description: 'Presente de aniversário', cents: 12990, category: 'CA', from: bank },
    { day: 10, description: 'Supermercado', cents: 19845, category: 'AM', from: bank },
    {
      day: 12,
      description: 'Combustível da viagem',
      cents: 18000,
      category: 'T',
      from: blue,
      split: 9000,
    },
    {
      day: 13,
      description: 'Pousada no fim de semana',
      cents: 48000,
      category: 'L',
      from: 'Rafael',
      split: true,
    },
    {
      day: 16,
      description: 'Almoço na estrada',
      cents: 13400,
      category: 'CF',
      from: bank,
      split: true,
    },
    { day: 18, description: 'Cafeteria', cents: 3150, category: 'CF', from: bank },
    { day: 20, description: 'Supermercado', cents: 28730, category: 'AM', from: blue, split: true },
    { day: 22, description: 'Panelas', cents: 23900, category: 'H', from: blue },
    { day: 24, description: 'Estorno: panelas', cents: -23900, category: 'H', from: blue },
    { day: 26, description: 'Padaria', cents: 3420, category: 'AM', from: bank },
  ],
  [
    { day: 1, description: 'Feira', cents: 7340, category: 'AM', from: bank },
    { day: 2, description: 'Supermercado', cents: 37910, category: 'AM', from: green, split: true },
    { day: 3, description: 'Recarga do bilhete', cents: 8000, category: 'T', from: bank },
    { day: 5, description: 'Rodízio de massas', cents: 11800, category: 'CF', from: green },
    { day: 6, description: 'Remédios', cents: 4870, category: 'S', from: bank },
    { day: 7, description: 'Jogo de tabuleiro', cents: 15990, category: 'L', from: green },
    { day: 9, description: 'Almoço no trabalho', cents: 4120, category: 'CF', from: bank },
    { day: 11, description: 'Supermercado', cents: 21560, category: 'AM', from: bank },
    {
      day: 14,
      description: 'Aula particular',
      cents: 30000,
      category: 'RE',
      from: bank,
      type: 'income',
    },
    {
      day: 15,
      description: 'Jantar com o Rafael',
      cents: 14600,
      category: 'CF',
      from: 'Rafael',
      split: true,
    },
    { day: 18, description: 'Supermercado', cents: 31248, category: 'AM', from: blue, split: true },
    { day: 21, description: 'Pizzaria', cents: 11200, category: 'CF', from: blue },
    { day: 22, description: 'Farmácia', cents: 6490, category: 'S', from: green },
    { day: 23, description: 'Padaria', cents: 2980, category: 'AM', from: bank },
    { day: 24, description: 'Corrida de aplicativo', cents: 2870, category: 'T', from: blue },
    { day: 26, description: 'Cinema', cents: 7200, category: 'L', from: green },
  ],
  [
    { day: 0, description: 'Feira', cents: 8430, category: 'AM', from: bank },
    { day: 1, description: 'Almoço no trabalho', cents: 4850, category: 'CF', from: blue },
    { day: 2, description: 'Recarga do bilhete', cents: 6000, category: 'T', from: bank },
    { day: 3, description: 'Supermercado', cents: 42836, category: 'AM', from: green, split: true },
    { day: 4, description: 'Fone de ouvido', cents: 14990, category: 'CA', from: green },
    { day: 5, description: 'Show', cents: 12000, category: 'L', from: green },
    { day: 6, description: 'Restaurante', cents: 16400, category: 'CF', from: green, split: 9400 },
    { day: 7, description: 'Supermercado', cents: 26815, category: 'AM', from: bank },
    {
      day: 8,
      description: 'Jantar com o Rafael',
      cents: 18000,
      category: 'CF',
      from: 'Rafael',
      split: 9000,
    },
    { day: 10, description: 'Hamburgueria', cents: 7890, category: 'CF', from: green },
    { day: 11, description: 'Livros', cents: 9480, category: 'P', from: blue },
    { day: 12, description: 'Estorno: fone de ouvido', cents: -14990, category: 'CA', from: green },
    { day: 13, description: 'Feira', cents: 6120, category: 'AM', from: bank },
    { day: 14, description: 'Cafeteria', cents: 2450, category: 'CF', from: bank },
    {
      day: 7,
      description: 'Trabalho avulso',
      cents: 220000,
      category: 'RE',
      from: bank,
      type: 'income',
      dueOnDay: 22,
    },
  ],
  [],
  [
    {
      day: 15,
      description: 'Seguro do carro',
      cents: 148000,
      category: 'T',
      from: bank,
      dueOnDay: 15,
    },
  ],
];
