import { randomUUID } from 'node:crypto';
import { hashPassword } from '../../src/lib/password.js';
import { asOwner, asOwnerUnguarded } from './db.js';

/**
 * Fábricas de dados para os testes. As próximas issues vão preenchendo:
 *   - makeUser, makeWorkspace, addMember (BE-007)
 *   - makePerson (BE-023 em diante)
 *   - makeAccount (BE-030 em diante), makeCategory (BE-035 em diante)
 *   - makeCycle (BE-031 em diante), makeTransaction (BE-033 em diante)
 *   - makePerson, makeSplitRule (BE-040 em diante)
 *   - makeInstallmentPlan (BE-087 em diante), makeRecurringTemplate (BE-094 em diante)
 * Todas gravam com asOwner() (test/helpers/db.ts) e devolvem a linha criada.
 */
export interface TestUser {
  id: string;
  email: string;
}

export type TestRole = 'owner' | 'editor' | 'viewer';

export interface TestWorkspace {
  id: string;
  name: string;
}

/** Usuário ativo, sem senha (os testes entram com `login(user)`). */
export async function makeUser(overrides: { email?: string; display_name?: string } = {}) {
  const email = overrides.email ?? `user-${randomUUID()}@example.com`;
  const { rows } = await asOwner<TestUser>(
    `INSERT INTO users (email, display_name) VALUES ($1, $2) RETURNING id, email::text`,
    [email, overrides.display_name ?? 'Usuário de teste'],
  );
  return rows[0]!;
}

/** Workspace criado por `owner`, que entra como membro `owner`. */
export async function makeWorkspace(owner: { id: string }, name = 'Casa'): Promise<TestWorkspace> {
  const { rows } = await asOwner<TestWorkspace>(
    `INSERT INTO workspaces (name, created_by) VALUES ($1, $2) RETURNING id, name`,
    [name, owner.id],
  );
  const ws = rows[0]!;
  await addMember(ws, owner, 'owner');
  return ws;
}

/** Põe `user` no workspace com o papel dado. */
export async function addMember(ws: { id: string }, user: { id: string }, role: TestRole) {
  await asOwner(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`, [
    ws.id,
    user.id,
    role,
  ]);
}

/** Senha padrão de `makeRegisteredUser`. */
export const TEST_PASSWORD = 'senha-super-secreta-123';

/**
 * Usuário completo, como o cadastro cria (`bootstrap_user()`: credencial, workspace pessoal,
 * pessoa "eu" e categorias), com senha: serve para testar o login de verdade (BE-012).
 * `passwordHash` permite gravar um hash pronto (por exemplo, com parâmetros antigos).
 */
export async function makeRegisteredUser(
  overrides: { email?: string; password?: string; passwordHash?: string; name?: string } = {},
): Promise<TestUser & { password: string; workspaceId: string }> {
  const email = overrides.email ?? `user-${randomUUID()}@example.com`;
  const password = overrides.password ?? TEST_PASSWORD;
  const passwordHash = overrides.passwordHash ?? (await hashPassword(password));
  const { rows } = await asOwner<{ user_id: string; workspace_id: string }>(
    'SELECT user_id, workspace_id FROM bootstrap_user($1, $2, $3)',
    [email, overrides.name ?? 'Usuário de teste', passwordHash],
  );
  return { id: rows[0]!.user_id, email, password, workspaceId: rows[0]!.workspace_id };
}

export interface TestAccount {
  id: string;
  name: string;
  kind: string;
}

/**
 * Conta no workspace (BE-030 em diante). Padrão: `checking`, `sort_order` 0, ativa. Cartão
 * (`credit_card`) sem `due_day` ganha `due_day: 4`, porque o banco exige vencimento: com `closing_day: 3`, a fatura
 * do ciclo 05/12 → 04/01 fecha em 03/01 e recebe as compras do ciclo inteiro (BE-155).
 */
export async function makeAccount(
  ws: { id: string },
  overrides: {
    name?: string;
    kind?: 'credit_card' | 'checking' | 'cash' | 'loan' | 'other';
    institution?: string | null;
    closing_day?: number | null;
    due_day?: number | null;
    credit_limit_cents?: number | null;
    color?: string | null;
    sort_order?: number;
    archived?: boolean;
  } = {},
): Promise<TestAccount> {
  const kind = overrides.kind ?? 'checking';
  const dueDay = overrides.due_day ?? (kind === 'credit_card' ? 4 : null);
  const { rows } = await asOwner<TestAccount>(
    `INSERT INTO accounts (workspace_id, name, kind, institution, closing_day, due_day,
                           credit_limit_cents, color, sort_order, archived_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $10 THEN now() END)
     RETURNING id, name, kind::text`,
    [
      ws.id,
      overrides.name ?? `Conta ${randomUUID().slice(0, 8)}`,
      kind,
      overrides.institution ?? null,
      overrides.closing_day ?? null,
      dueDay,
      overrides.credit_limit_cents ?? null,
      overrides.color ?? null,
      overrides.sort_order ?? 0,
      overrides.archived ?? false,
    ],
  );
  return rows[0]!;
}

export interface TestCategory {
  id: string;
  name: string;
}

/**
 * Categoria no workspace (BE-035 em diante). Padrão: `expense`, sem código nem cor, `sort_order` 0,
 * ativa. `parent_id` cria uma subcategoria.
 */
export async function makeCategory(
  ws: { id: string },
  overrides: {
    name?: string;
    code?: string | null;
    parent_id?: string | null;
    scope?: 'expense' | 'income' | 'both';
    color?: string | null;
    sort_order?: number;
    archived?: boolean;
  } = {},
): Promise<TestCategory> {
  const { rows } = await asOwner<TestCategory>(
    `INSERT INTO categories (workspace_id, parent_id, code, name, scope, color, sort_order,
                             archived_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8 THEN now() END)
     RETURNING id, name`,
    [
      ws.id,
      overrides.parent_id ?? null,
      overrides.code ?? null,
      overrides.name ?? `Categoria ${randomUUID().slice(0, 8)}`,
      overrides.scope ?? 'expense',
      overrides.color ?? null,
      overrides.sort_order ?? 0,
      overrides.archived ?? false,
    ],
  );
  return rows[0]!;
}

export interface TestCycle {
  id: string;
  start_date: string;
  end_date: string;
  status: string;
}

/**
 * Ciclo no workspace (BE-031 em diante). `reference_month` é o dia 1 do mês de `start_date` e
 * `label` padrão é o próprio mês; `status` padrão `planned`.
 */
export async function makeCycle(
  ws: { id: string },
  cycle: {
    start_date: string;
    end_date: string;
    status?: 'planned' | 'open' | 'closed';
    label?: string;
  },
): Promise<TestCycle> {
  const { rows } = await asOwner<TestCycle>(
    `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status,
                         closed_at)
     VALUES ($1, $2, date_trunc('month', $3::date)::date, $3, $4, $5::cycle_status,
             CASE WHEN $5::cycle_status = 'closed' THEN now() END)
     RETURNING id, start_date::text, end_date::text, status::text`,
    [
      ws.id,
      cycle.label ?? cycle.start_date.slice(0, 7),
      cycle.start_date,
      cycle.end_date,
      cycle.status ?? 'planned',
    ],
  );
  return rows[0]!;
}

/**
 * Lançamento mínimo (BE-033 em diante): despesa de R$ 10,00 no ciclo, na conta dada, com
 * `occurred_on` = início do ciclo. `deleted` grava como excluído de forma suave. `type` e
 * `category_id` (BE-037) trocam o tipo e põem categoria; `split_rule_id` (BE-045) põe a regra (as
 * partes não são gravadas: use `replaceShares` ou grave à mão).
 */
export async function makeTransaction(
  ws: { id: string },
  tx: {
    cycle: { id: string; start_date: string };
    account_id?: string | null;
    category_id?: string | null;
    type?: 'expense' | 'income';
    description?: string;
    amount_cents?: number;
    deleted?: boolean;
    split_rule_id?: string | null;
  },
): Promise<{ id: string }> {
  const { rows } = await asOwnerUnguarded<{ id: string }>(
    `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description, amount_cents,
                               occurred_on, deleted_at, category_id, split_rule_id)
     VALUES ($1, $2, $8::entry_type, $3, $4, $5, $6, CASE WHEN $7 THEN now() END, $9, $10)
     RETURNING id`,
    [
      ws.id,
      tx.cycle.id,
      tx.account_id ?? null,
      tx.description ?? 'Compra',
      tx.amount_cents ?? 1000,
      tx.cycle.start_date,
      tx.deleted ?? false,
      tx.type ?? 'expense',
      tx.category_id ?? null,
      tx.split_rule_id ?? null,
    ],
  );
  return rows[0]!;
}

export interface TestPerson {
  id: string;
  name: string;
}

/** Pessoa no workspace (BE-040 em diante). Padrão: não é "eu", ativa. */
export async function makePerson(
  ws: { id: string },
  overrides: { name?: string; archived?: boolean } = {},
): Promise<TestPerson> {
  const { rows } = await asOwner<TestPerson>(
    `INSERT INTO people (workspace_id, name, archived_at)
     VALUES ($1, $2, CASE WHEN $3 THEN now() END)
     RETURNING id, name`,
    [ws.id, overrides.name ?? `Pessoa ${randomUUID().slice(0, 8)}`, overrides.archived ?? false],
  );
  return rows[0]!;
}

export interface TestSplitRule {
  id: string;
  name: string;
}

/**
 * Regra de divisão no workspace (BE-040 em diante), com os participantes dados. `percent` vale
 * para `method = percent` e `income_cents` para `income_proportional`; em `equal`, nenhum.
 */
export async function makeSplitRule(
  ws: { id: string },
  rule: {
    name?: string;
    method: 'income_proportional' | 'percent' | 'equal';
    archived?: boolean;
    participants: { person_id: string; percent?: number; income_cents?: number }[];
  },
): Promise<TestSplitRule> {
  const { rows } = await asOwner<TestSplitRule>(
    `INSERT INTO split_rules (workspace_id, name, method, archived_at)
     VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)
     RETURNING id, name`,
    [ws.id, rule.name ?? `Regra ${randomUUID().slice(0, 8)}`, rule.method, rule.archived ?? false],
  );
  const created = rows[0]!;
  for (const p of rule.participants) {
    await asOwner(
      `INSERT INTO split_rule_participants
         (workspace_id, split_rule_id, person_id, percent, income_cents)
       VALUES ($1, $2, $3, $4, $5)`,
      [ws.id, created.id, p.person_id, p.percent ?? null, p.income_cents ?? null],
    );
  }
  return created;
}

export interface TestInstallmentPlan {
  id: string;
}

/**
 * Parcelamento no workspace (BE-087 em diante), sem lançamentos: as parcelas são geradas por
 * `syncInstallments`. Padrão: R$ 280,63 em 10x, sem categoria nem regra.
 */
export async function makeInstallmentPlan(
  ws: { id: string },
  plan: {
    account_id: string;
    first_reference_month: string;
    installments_count?: number;
    installment_amount_cents?: number;
    first_installment_amount_cents?: number | null;
    total_amount_cents?: number | null;
    description?: string;
    category_id?: string | null;
    split_rule_id?: string | null;
    purchase_date?: string | null;
    cancelled?: boolean;
  },
): Promise<TestInstallmentPlan> {
  const { rows } = await asOwner<TestInstallmentPlan>(
    `INSERT INTO installment_plans (workspace_id, account_id, category_id, split_rule_id,
                                    description, installment_amount_cents, installments_count,
                                    first_reference_month, purchase_date, cancelled_at,
                                    first_installment_amount_cents, total_amount_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $10 THEN now() END, $11, $12)
     RETURNING id`,
    [
      ws.id,
      plan.account_id,
      plan.category_id ?? null,
      plan.split_rule_id ?? null,
      plan.description ?? 'Notebook',
      plan.installment_amount_cents ?? 28063,
      plan.installments_count ?? 10,
      plan.first_reference_month,
      plan.purchase_date ?? null,
      plan.cancelled ?? false,
      plan.first_installment_amount_cents ?? null,
      plan.total_amount_cents ?? null,
    ],
  );
  return rows[0]!;
}

export interface TestRecurringTemplate {
  id: string;
}

/**
 * Modelo recorrente no workspace (BE-094 em diante), sem lançamentos: eles são gerados por
 * `applyRecurring`. Padrão: despesa "Condomínio" de R$ 650,00, sem dia, conta, categoria nem regra.
 */
export async function makeRecurringTemplate(
  ws: { id: string },
  template: {
    starts_on_month: string;
    ends_on_month?: string | null;
    type?: 'expense' | 'income';
    description?: string;
    amount_cents?: number;
    account_id?: string | null;
    category_id?: string | null;
    counterparty_person_id?: string | null;
    split_rule_id?: string | null;
    day_of_month?: number | null;
    archived?: boolean;
  },
): Promise<TestRecurringTemplate> {
  const { rows } = await asOwner<TestRecurringTemplate>(
    `INSERT INTO recurring_templates (workspace_id, type, description, amount_cents, account_id,
                                      category_id, counterparty_person_id, split_rule_id,
                                      day_of_month, starts_on_month, ends_on_month, archived_at)
     VALUES ($1, $2::entry_type, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $12 THEN now() END)
     RETURNING id`,
    [
      ws.id,
      template.type ?? 'expense',
      template.description ?? 'Condomínio',
      template.amount_cents ?? 65000,
      template.account_id ?? null,
      template.category_id ?? null,
      template.counterparty_person_id ?? null,
      template.split_rule_id ?? null,
      template.day_of_month ?? null,
      template.starts_on_month,
      template.ends_on_month ?? null,
      template.archived ?? false,
    ],
  );
  return rows[0]!;
}

export interface TestGoal {
  id: string;
  name: string;
}

/**
 * Reserva no workspace (BE-123 em diante), sem planejado nem movimentos. Padrão: alvo de
 * R$ 10.000,00, sem saldo inicial, com aporte mensal de R$ 500,00.
 */
export async function makeGoal(
  ws: { id: string },
  goal: {
    name?: string;
    target_cents?: number | null;
    initial_balance_cents?: number;
    monthly_contribution_cents?: number;
    archived?: boolean;
  } = {},
): Promise<TestGoal> {
  const { rows } = await asOwner<TestGoal>(
    `INSERT INTO goals (workspace_id, name, target_cents, initial_balance_cents,
                        monthly_contribution_cents, archived_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() END)
     RETURNING id, name`,
    [
      ws.id,
      goal.name ?? `Reserva ${randomUUID().slice(0, 8)}`,
      goal.target_cents === undefined ? 1000000 : goal.target_cents,
      goal.initial_balance_cents ?? 0,
      goal.monthly_contribution_cents ?? 50000,
      goal.archived ?? false,
    ],
  );
  return rows[0]!;
}

/** Aporte (+) ou retirada (−) numa reserva, no início do ciclo (BE-123 em diante). */
export async function makeGoalMovement(
  ws: { id: string },
  goal: { id: string },
  cycle: { id: string; start_date: string },
  amount_cents: number,
): Promise<{ id: string }> {
  const { rows } = await asOwnerUnguarded<{ id: string }>(
    `INSERT INTO goal_movements (workspace_id, goal_id, cycle_id, amount_cents, occurred_on)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [ws.id, goal.id, cycle.id, amount_cents, cycle.start_date],
  );
  return rows[0]!;
}

/** Aporte planejado de uma reserva num ciclo (BE-123 em diante). */
export async function makeGoalPlan(
  ws: { id: string },
  goal: { id: string },
  cycle: { id: string },
  planned_cents: number,
): Promise<void> {
  await asOwnerUnguarded(
    `INSERT INTO goal_cycle_plans (workspace_id, goal_id, cycle_id, planned_cents)
     VALUES ($1, $2, $3, $4)`,
    [ws.id, goal.id, cycle.id, planned_cents],
  );
}
