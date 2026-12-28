// De nome para id: o agente fala como a pessoa fala ("mercado", "dez-26"), e não por id.
import { ApiError } from '../../../lib/errors.js';
import type { WsCtx } from '../../../plugins/workspace.js';
import { listAccounts } from '../../accounts/service.js';
import type { AccountBody } from '../../accounts/schemas.js';
import { listCategories } from '../../categories/service.js';
import type { CategoryBody } from '../../categories/schemas.js';
import type { CycleBody } from '../../cycles/schemas.js';
import { listCycles } from '../../cycles/service.js';
import { listGoals } from '../../goals/service.js';
import type { GoalBody } from '../../goals/schemas.js';
import { listPeople } from '../../people/service.js';
import type { PersonListItemBody } from '../../people/schemas.js';
import { listCards } from '../../prepaid/service.js';
import type { CardBody } from '../../prepaid/schemas.js';

/** Opções citadas num erro: o bastante para escolher, sem despejar o cadastro inteiro. */
const MAX_OPTIONS = 15;

/** Sem acento, sem diferença de maiúsculas e sem espaços sobrando. */
export const normalize = (text: string) =>
  text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

interface Candidate {
  id: string;
  /** Como aparece nas opções do erro. */
  label: string;
  /** Nomes pelos quais atende. */
  names: string[];
  archived?: boolean;
}

/**
 * O item com este id ou nome. Nome inteiro ganha de pedaço de nome, e ativo ganha de arquivado. Mais de
 * um no mesmo nível, ou nenhum: erro com as opções, para o agente escolher ou perguntar à pessoa.
 */
export function pick<T extends Candidate>(what: string, value: string, items: T[]): T {
  const wanted = normalize(value);
  const byId = items.find((item) => item.id === wanted);
  if (byId) return byId;

  const exact = (item: T) => item.names.some((name) => normalize(name) === wanted);
  const partial = (item: T) =>
    wanted !== '' && item.names.some((name) => normalize(name).includes(wanted));
  for (const matches of [exact, partial]) {
    for (const archived of [false, true]) {
      const found = items.filter((item) => (item.archived ?? false) === archived && matches(item));
      if (found.length === 1) return found[0]!;
      if (found.length > 1) {
        throw refuse(`Mais de um resultado para ${what} "${value}". Diga qual destes`, found);
      }
    }
  }
  throw refuse(
    `Não encontrei ${what} "${value}". Opções`,
    items.filter((item) => !item.archived),
  );
}

function refuse(message: string, options: Candidate[]): ApiError {
  const labels = options.slice(0, MAX_OPTIONS).map((option) => option.label);
  const rest = options.length - labels.length;
  const list = labels.length > 0 ? labels.join('; ') : 'nenhuma, o cadastro está vazio';
  return new ApiError(
    422,
    'INVALID_REFERENCE',
    `${message}: ${list}${rest > 0 ? `; e mais ${rest}` : ''}.`,
  );
}

/** Todos os ciclos, do mais novo para o mais antigo. */
export const allCycles = async ({ tx, ws }: WsCtx) =>
  (await listCycles(tx, ws.id, { limit: 120 })).items;

/** `atual` (o aberto), nome, mês (`2026-12`) ou id. */
export async function resolveCycle(ctx: WsCtx, value: string): Promise<CycleBody> {
  const cycles = await allCycles(ctx);
  const candidates = cycles.map((cycle) => ({
    id: cycle.id,
    label: cycle.label,
    names: [cycle.label, cycle.reference_month.slice(0, 7)],
    cycle,
  }));
  if (normalize(value) !== 'atual') return pick('o ciclo', value, candidates).cycle;

  const open = cycles.find((cycle) => cycle.status === 'open');
  if (open) return open;
  throw refuse('Não há ciclo aberto. Peça um destes pelo nome', candidates);
}

export interface NamedCategory {
  category: CategoryBody;
  /** `Transporte > Gasolina` numa subcategoria. */
  path: string;
}

/** As categorias por id, inclusive as arquivadas, que ainda aparecem em lançamentos antigos. */
export async function categoriesById({ tx, ws }: WsCtx): Promise<Map<string, NamedCategory>> {
  const { items } = await listCategories(tx, ws.id, { include_archived: true });
  const names = new Map(items.map((c) => [c.id, c.name]));
  return new Map(
    items.map((category) => {
      const parent = category.parent_id ? names.get(category.parent_id) : undefined;
      const path = parent ? `${parent} > ${category.name}` : category.name;
      return [category.id, { category, path }];
    }),
  );
}

export function pickCategory(categories: Map<string, NamedCategory>, value: string) {
  return pick(
    'a categoria',
    value,
    [...categories.values()].map(({ category, path }) => ({
      id: category.id,
      label: path,
      names: [category.name, path, ...(category.code ? [category.code] : [])],
      archived: category.archived_at !== null,
    })),
  );
}

export async function accountsById({ tx, ws }: WsCtx): Promise<Map<string, AccountBody>> {
  const { items } = await listAccounts(tx, ws.id, { include_archived: true });
  return new Map(items.map((account) => [account.id, account]));
}

export async function peopleById({ tx, ws }: WsCtx): Promise<Map<string, PersonListItemBody>> {
  const { items } = await listPeople(tx, ws.id, { include_archived: true });
  return new Map(items.map((person) => [person.id, person]));
}

export async function allGoals({ tx, ws }: WsCtx): Promise<GoalBody[]> {
  return (await listGoals(tx, ws.id, { include_archived: true })).items;
}

export async function allPrepaidCards({ tx, ws }: WsCtx): Promise<CardBody[]> {
  return (await listCards(tx, ws.id, { include_archived: true })).items;
}

/** Conta, pessoa, reserva ou cartão pré-pago pelo nome. */
export function pickNamed<T extends { id: string; name: string; archived_at: string | null }>(
  what: string,
  value: string,
  items: Iterable<T>,
): T {
  const candidates = [...items].map((item) => ({
    id: item.id,
    label: item.name,
    names: [item.name],
    archived: item.archived_at !== null,
    item,
  }));
  return pick(what, value, candidates).item;
}
