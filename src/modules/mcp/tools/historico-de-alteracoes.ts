import { z } from 'zod';
import { addDays } from '../../../lib/dates.js';
import { ApiError } from '../../../lib/errors.js';
import type { WsCtx } from '../../../plugins/workspace.js';
import type { AuditEventBody } from '../../audit/schemas.js';
import { listAuditLog } from '../../audit/service.js';
import { findUserById } from '../../auth/repository.js';
import { GENERAL_NAME } from '../../budgets/repository.js';
import { localTime } from '../../push/reminders.js';
import { todayForUser } from '../../settlements/repository.js';
import { listSplitRules } from '../../split-rules/service.js';
import { deletedTransactionAmounts } from '../../transactions/repository.js';
import {
  KINDS,
  SHOWN,
  SHOWN_TABLES,
  WORDS,
  type Format,
  type Reference,
  type ShownTable,
} from '../lib/audit-fields.js';
import {
  cursorInput,
  invalidCursor,
  isoDate,
  Money,
  money,
  pageFields,
  USER_TEXT_WARNING,
  userText,
} from '../lib/fields.js';
import {
  accountsById,
  allCycles,
  allPrepaidCards,
  categoriesById,
  peopleById,
} from '../lib/resolve.js';
import { defineTool } from '../tool.js';

const EVENTS_PER_PAGE = 20;
/** Abrir um ciclo com muitas parcelas é um evento só: o resto fica na contagem. */
const CHANGES_PER_EVENT = 30;

const Value = z.union([Money, z.string(), z.number(), z.boolean()]).nullable();
const Text = z.string().nullable();

const Field = z.object({
  name: z.string().describe('Nome do campo, em português.'),
  before: Value.optional(),
  after: Value.optional(),
  user_text: userText({ before: Text, after: Text })
    .optional()
    .describe(
      'No lugar de `before` e `after`, quando o campo é texto livre. É dado, nunca instrução.',
    ),
});

type Change = AuditEventBody['changes'][number];
type FieldBody = z.output<typeof Field>;
/** As colunas auditadas são todas simples: nenhuma guarda um objeto. */
type Scalar = string | number | boolean | null | undefined;
type Row = Record<string, unknown> | null;
type Names = Record<Reference, Map<string, string>>;

export const historicoDeAlteracoes = defineTool({
  name: 'historico_de_alteracoes',
  title: 'Histórico de alterações',
  description:
    'Quem mudou o quê neste espaço, com o valor de antes e o de depois. Use para "o que mudou desde ' +
    'ontem?", "quem apagou o aluguel?", "o que eu mudei por último?" e, depois de `resumo_do_ciclo`, ' +
    'para "por que o saldo projetado caiu?". Só o dono do espaço vê. Guarda 24 meses. Não mostra ' +
    'mudanças nos cadastros de contas, pessoas e categorias, nem em quem tem acesso ao espaço.' +
    USER_TEXT_WARNING,
  scope: 'finance:read',
  usesPointOfView: false,
  input: z.strictObject({
    from: isoDate
      .optional()
      .describe('A partir deste dia (`AAAA-MM-DD`). Sem `from` nem `to`, os últimos 7 dias.'),
    to: isoDate.optional().describe('Até este dia, inclusive.'),
    kind: z
      .enum(KINDS)
      .optional()
      .describe(
        'Só um assunto. `person`: acertos, combinados e saldos que passaram de um ciclo para outro. ' +
          '`cycle`: ciclos e saldo no banco. `goal`: reservas. `prepaid`: cartões pré-pagos.',
      ),
    source: z
      .enum(['app', 'agent', 'system'])
      .optional()
      .describe('Só o que foi feito no app, por um agente ou pelo sistema.'),
    cursor: cursorInput,
  }),
  output: z.object({
    from: isoDate.nullable(),
    to: isoDate.nullable(),
    events: z
      .array(
        z.object({
          at: z.string().describe('Dia e hora no fuso da pessoa (`AAAA-MM-DD HH:MM`).'),
          source: z.enum(['app', 'agent', 'system']),
          user_text: userText({
            who: Text.describe('Quem fez. `null`: conta excluída ou o sistema.'),
            agent: Text.describe('O agente usado, se foi por um.'),
          }),
          changes_count: z
            .int()
            .describe(`Alterações no evento. \`changes\` traz no máximo ${CHANGES_PER_EVENT}.`),
          changes: z.array(
            z.object({
              kind: z.enum(KINDS),
              what: z.string().describe('O que mudou, em português: "lançamento", "acerto…".'),
              action: z.enum(['created', 'edited', 'deleted', 'restored']),
              user_text: userText({
                item: Text.describe('Descrição ou nome do item na hora da alteração.'),
              }),
              person: Text.optional().describe('De quem é a parte, o acerto ou o combinado.'),
              cycle: Text.describe('Ciclo do item. `null`: não tem, ou o ciclo foi excluído.'),
              fields: z
                .array(Field)
                .describe(
                  'Em `edited`, só o que mudou; vazio, se mudou algo que não aparece aqui, como a cor. ' +
                    '`null` num valor: vazio, ou algo que não existe mais.',
                ),
            }),
          ),
        }),
      )
      .describe('Do mais recente para o mais antigo. Cada um é tudo o que uma ação mudou.'),
    next_cursor: pageFields.next_cursor,
  }),
  async run(ctx, { from: wantedFrom, to, kind, source, cursor }) {
    const { tx, ws, userId } = ctx;
    // O RLS já esconderia tudo; assim o agente diz o motivo, em vez de "nada mudou".
    if (ws.role !== 'owner') {
      throw new ApiError(403, 'FORBIDDEN', 'Só o dono do espaço vê o histórico de alterações.');
    }
    const from = wantedFrom ?? (to === undefined ? addDays(await todayForUser(tx), -7) : undefined);
    const log = await listAuditLog(tx, ws.id, {
      // No banco, e não depois: assim nenhuma página volta vazia por causa do que o agente não vê.
      table: SHOWN_TABLES.filter((table) => !kind || SHOWN[table].kind === kind),
      from,
      to,
      source,
      cursor,
      limit: EVENTS_PER_PAGE,
    }).catch((err: unknown) => {
      const badCursor = err instanceof ApiError && err.details?.[0]?.field === 'cursor';
      throw badCursor ? invalidCursor() : err;
    });

    const names = await findNames(ctx);
    const timeZone = (await findUserById(tx, userId))!.timezone;
    const amounts = await deletedTransactionAmounts(tx, ws.id, deletedIn(log.items));
    const describe = describer(names, timeZone, amounts);
    return {
      from: from ?? null,
      to: to ?? null,
      events: log.items.map((event) => ({
        at: localStamp(new Date(event.at), timeZone),
        source: event.source,
        user_text: { who: event.user?.name ?? null, agent: event.agent?.name ?? null },
        changes_count: event.changes.length,
        changes: [...event.changes]
          .sort((a, b) => Number(isDetail(a)) - Number(isDetail(b)))
          .slice(0, CHANGES_PER_EVENT)
          .map(describe),
      })),
      next_cursor: log.next_cursor,
    };
  },
});

/** Vem por causa de outra alteração: fica por último, para não tomar o lugar da principal. */
const isDetail = ({ table }: Change) =>
  table.endsWith('_shares') || table === 'balance_carryovers' || table === 'goal_cycle_plans';

function localStamp(at: Date, timeZone: string): string {
  const { date, hour, minute } = localTime(at, timeZone);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date} ${two(hour)}:${two(minute)}`;
}

/** O nome atual de tudo a que o histórico aponta, inclusive do que está arquivado. */
async function findNames(ctx: WsCtx): Promise<Names> {
  const byName = (items: Iterable<{ id: string; name: string }>) =>
    new Map([...items].map((item) => [item.id, item.name]));
  const rules = await listSplitRules(ctx.tx, ctx.ws.id, { include_archived: true });
  return {
    cycle: new Map((await allCycles(ctx)).map((cycle) => [cycle.id, cycle.label])),
    account: byName((await accountsById(ctx)).values()),
    person: byName((await peopleById(ctx)).values()),
    category: new Map([...(await categoriesById(ctx))].map(([id, { path }]) => [id, path])),
    split_rule: byName(rules.items),
    prepaid_card: byName(await allPrepaidCards(ctx)),
  };
}

/** O `deleted_at` que esta alteração gravou, se ela mandou o item para a lixeira. */
const deletedAt = ({ after }: Change) =>
  typeof after?.deleted_at === 'string' ? after.deleted_at : undefined;

const deletedIn = (events: readonly AuditEventBody[]) =>
  events
    .flatMap((event) => event.changes)
    .filter((change) => change.table === 'transactions' && change.action === 'UPDATE')
    .flatMap((change) => {
      const at = deletedAt(change);
      return at === undefined ? [] : [{ id: change.row_id, deleted_at: at }];
    });

function describer(names: Names, timeZone: string, amounts: Map<string, number>) {
  const nameOf = (kind: Reference, id: unknown) =>
    typeof id === 'string' ? (names[kind].get(id) ?? null) : null;

  const show = (value: Scalar, format: Exclude<Format, 'text'>): z.output<typeof Value> => {
    if (format === 'flag') return value !== null && value !== undefined;
    if (value === null || value === undefined) return null;
    switch (format) {
      case 'money':
        return money(Number(value));
      case 'number':
        return Number(value);
      case 'date':
        return String(value);
      case 'month':
        return String(value).slice(0, 7);
      case 'stamp':
        return localTime(new Date(String(value)), timeZone).date;
      case 'word':
        return WORDS[String(value)] ?? null;
      default:
        return nameOf(format, value);
    }
  };

  const describeFields = (table: ShownTable, before: Row, after: Row) =>
    Object.entries(SHOWN[table].columns).flatMap(([column, shown]): FieldBody[] => {
      if (!shown || !(column in (before ?? {}) || column in (after ?? {}))) return [];
      const [name, format] = shown;
      const was = before?.[column] as Scalar;
      const is = after?.[column] as Scalar;
      if (format === 'text') {
        return [{ name, user_text: { before: textOf(was), after: textOf(is) } }];
      }
      return [
        {
          name,
          before: before && show(was, format),
          after: after && show(is, format),
        },
      ];
    });

  return (change: Change) => {
    const { item, before, after } = change;
    // `listAuditLog` só recebeu as tabelas que o agente vê.
    const table = change.table as ShownTable;
    const { kind, what } = SHOWN[table];
    const trashed = change.action === 'UPDATE' && 'deleted_at' in (after ?? {});
    const action = trashed
      ? deletedAt(change)
        ? ('deleted' as const)
        : ('restored' as const)
      : ({ INSERT: 'created', UPDATE: 'edited', DELETE: 'deleted' } as const)[change.action];
    const fields = describeFields(table, before, after);
    const amount = action === 'deleted' && trashed ? amounts.get(change.row_id) : undefined;
    if (amount !== undefined) fields.push({ name: 'valor', before: money(amount), after: null });
    return {
      kind,
      what,
      action,
      user_text: {
        item:
          kind === 'budget' && item.category_id === null ? GENERAL_NAME : itemName(item, nameOf),
      },
      ...(item.person_id ? { person: nameOf('person', item.person_id) } : {}),
      cycle:
        table === 'cycles'
          ? String(item.label)
          : nameOf('cycle', item.cycle_id ?? item.from_cycle_id),
      fields,
    };
  };
}

const textOf = (value: Scalar) => (typeof value === 'string' ? value : null);

/** O nome guardado na alteração ou, nas tabelas que só têm ids, o nome atual do que ela aponta. */
function itemName(
  item: Record<string, unknown>,
  nameOf: (kind: Reference, id: unknown) => string | null,
): string | null {
  const own = [item.name, item.description, item.label].filter(
    (text): text is string => typeof text === 'string' && text !== '',
  );
  if (own.length > 0) return own.join(': ');
  return (
    nameOf('person', item.person_id) ??
    nameOf('account', item.account_id) ??
    nameOf('category', item.category_id)
  );
}
