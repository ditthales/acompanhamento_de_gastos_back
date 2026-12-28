import { z } from 'zod';
import { listSplitRules } from '../../split-rules/service.js';
import {
  cursorInput,
  Money,
  money,
  pageFields,
  paginate,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import { accountsById, categoriesById, peopleById } from '../lib/resolve.js';
import type { WsCtx } from '../../../plugins/workspace.js';
import { defineTool } from '../tool.js';

const Item = z.object({
  name: z.string(),
  is_archived: z.boolean(),
  is_me: z.boolean().optional().describe('Pessoas: sou eu.'),
  account_kind: z
    .enum(['credit_card', 'checking', 'cash', 'loan', 'other'])
    .optional()
    .describe('Contas: `credit_card` é cartão, `loan` é empréstimo ou credor.'),
  closing_day: z
    .int()
    .nullable()
    .optional()
    .describe('Cartões: dia de fechamento do cadastro. O da fatura de um ciclo pode ser outro.'),
  due_day: z.int().nullable().optional().describe('Contas: dia de vencimento do cadastro.'),
  credit_limit: Money.nullable().optional().describe('Cartões: limite.'),
  code: z.string().nullable().optional().describe('Categorias: código curto.'),
  category_scope: z
    .enum(['expense', 'income', 'both'])
    .optional()
    .describe('Categorias: para despesas, receitas ou as duas.'),
  participants: z
    .array(z.object({ person: z.string(), ratio: z.number().describe('De 0 a 1.') }))
    .optional()
    .describe('Regras de divisão: quanto cabe a cada pessoa.'),
  user_text: userText({ notes: z.string().nullable() }).optional(),
});

type ItemBody = z.output<typeof Item>;

/** De onde sai cada cadastro e o que mostrar dele. */
const SOURCES: Record<string, (ctx: WsCtx) => Promise<ItemBody[]>> = {
  people: async (ctx) =>
    [...(await peopleById(ctx)).values()].map((p) => ({
      name: p.name,
      is_archived: p.archived_at !== null,
      is_me: p.is_self,
      user_text: { notes: p.notes },
    })),
  accounts: async (ctx) =>
    [...(await accountsById(ctx)).values()].map((a) => ({
      name: a.name,
      is_archived: a.archived_at !== null,
      account_kind: a.kind,
      closing_day: a.closing_day,
      due_day: a.due_day,
      credit_limit: a.credit_limit_cents === null ? null : money(a.credit_limit_cents),
    })),
  categories: async (ctx) =>
    [...(await categoriesById(ctx)).values()].map(({ category: c, path }) => ({
      name: path,
      is_archived: c.archived_at !== null,
      code: c.code,
      category_scope: c.scope,
    })),
  split_rules: async ({ tx, ws }) =>
    (await listSplitRules(tx, ws.id, { include_archived: true })).items.map((r) => ({
      name: r.name,
      is_archived: r.archived_at !== null,
      participants: r.participants.map((p) => ({ person: p.person_name, ratio: p.ratio })),
    })),
};

export const listarCadastros = defineTool({
  name: 'listar_cadastros',
  title: 'Listar cadastros',
  description:
    'Os nomes que existem neste espaço: pessoas, contas e cartões, categorias ou regras de divisão. Use ' +
    'para descobrir o nome certo antes de filtrar em outra ferramenta, ou para "quais cartões eu ' +
    'tenho?". Não traz gastos nem saldos. As datas de cada fatura estão em `faturas`.' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: false,
  input: z.strictObject({
    kind: z.enum(['people', 'accounts', 'categories', 'split_rules']).describe('Qual cadastro.'),
    include_archived: z.boolean().default(false).describe('Traz também os arquivados.'),
    cursor: cursorInput,
  }),
  output: z.object({ items: z.array(Item), ...pageFields }),
  async run(ctx, { kind, include_archived, cursor }) {
    const items = await SOURCES[kind]!(ctx);
    const { page, paging } = paginate(
      items.filter((item) => include_archived || !item.is_archived),
      cursor,
    );
    return { items: page, ...paging };
  },
});
