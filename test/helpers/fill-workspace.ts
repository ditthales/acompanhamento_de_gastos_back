import { asOwner, asOwnerUnguarded } from './db.js';
import {
  makeAccount,
  makeCategory,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRecurringTemplate,
  makeSplitRule,
  makeTransaction,
} from './factories.js';

/** Uma linha (ou mais) em cada tabela do espaço. */
export async function fillWorkspace(ws: { id: string }) {
  const bia = await makePerson(ws, { name: 'Bia' });
  const card = await makeAccount(ws, { name: 'Cartão', kind: 'credit_card' });
  const checking = await makeAccount(ws, { name: 'Conta', kind: 'checking' });
  const food = await makeCategory(ws, { name: 'Alimentação' });
  const jan = await makeCycle(ws, { start_date: '2027-01-01', end_date: '2027-01-31' });
  const feb = await makeCycle(ws, { start_date: '2027-02-01', end_date: '2027-02-28' });
  const rule = await makeSplitRule(ws, {
    method: 'percent',
    participants: [{ person_id: bia.id, percent: 100 }],
  });
  const plan = await makeInstallmentPlan(ws, {
    account_id: card.id,
    first_reference_month: '2027-01-01',
  });
  const recurring = await makeRecurringTemplate(ws, {
    account_id: checking.id,
    starts_on_month: '2027-01-01',
  });
  for (const [owner, id] of [
    ['installment_plan', plan.id],
    ['recurring_template', recurring.id],
  ]) {
    await asOwner(
      `INSERT INTO ${owner}_shares (workspace_id, ${owner}_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 100)`,
      [ws.id, id, bia.id],
    );
  }
  const market = await makeTransaction(ws, {
    cycle: jan,
    account_id: checking.id,
    category_id: food.id,
    description: 'Feira',
    amount_cents: 10_001,
    split_rule_id: rule.id,
  });
  const deleted = await makeTransaction(ws, {
    cycle: jan,
    description: 'Apagado',
    deleted: true,
  });
  await makeTransaction(ws, { cycle: feb, type: 'income', amount_cents: 500_000 });
  const w = [ws.id];
  await asOwner(
    `INSERT INTO due_reminders_sent (user_id, workspace_id, local_date)
     SELECT user_id, workspace_id, '2027-01-10' FROM workspace_members WHERE workspace_id = $1`,
    w,
  );
  await asOwner(
    `INSERT INTO workspace_invitations (workspace_id, email, access, person_id, token_hash,
                                        invited_by, expires_at)
     SELECT $1, 'convidada@exemplo.com', 'person', $2, sha256(gen_random_uuid()::text::bytea), user_id,
            now() + interval '7 days'
       FROM workspace_members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1`,
    [...w, bia.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
     VALUES ($1, $2, $3, 4000)`,
    [ws.id, market.id, bia.id],
  );
  await asOwnerUnguarded(
    `UPDATE transactions SET installment_plan_id = $2, installment_number = 3 WHERE id = $1`,
    [market.id, plan.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
     VALUES ($1, $2, $3, 100, '2027-01-10')`,
    [...w, bia.id, jan.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO balance_carryovers (workspace_id, person_id, from_cycle_id, to_cycle_id, amount_cents)
     VALUES ($1, $2, $3, $4, 100)`,
    [...w, bia.id, jan.id, feb.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO person_cycle_agreements (workspace_id, person_id, cycle_id, amount_cents)
     VALUES ($1, $2, $3, 100)`,
    [...w, bia.id, jan.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO budgets (workspace_id, category_id, amount_cents) VALUES ($1, $2, 100)`,
    [...w, food.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO budget_closures (workspace_id, category_id, cycle_id) VALUES ($1, $2, $3)`,
    [...w, food.id, jan.id],
  );
  const goal = await asOwner<{ id: string }>(
    `INSERT INTO goals (workspace_id, name, target_cents) VALUES ($1, 'Viagem', 1000) RETURNING id`,
    w,
  );
  await asOwnerUnguarded(
    `INSERT INTO goal_cycle_plans (workspace_id, goal_id, cycle_id, planned_cents)
     VALUES ($1, $2, $3, 100)`,
    [...w, goal.rows[0]!.id, jan.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO goal_movements (workspace_id, goal_id, cycle_id, amount_cents, occurred_on)
     VALUES ($1, $2, $3, 100, '2027-01-10')`,
    [...w, goal.rows[0]!.id, jan.id],
  );
  const prepaid = await asOwner<{ id: string }>(
    `INSERT INTO prepaid_cards (workspace_id, name, topup_cents, topup_day)
     VALUES ($1, 'Refeição', 80000, 1) RETURNING id`,
    w,
  );
  await asOwner(
    `INSERT INTO prepaid_movements (workspace_id, card_id, kind, amount_cents, occurred_on, description)
     VALUES ($1, $2, 'opening', 50000, '2027-01-05', NULL),
            ($1, $2, 'spend', -8000, '2027-01-10', 'Almoço')`,
    [...w, prepaid.rows[0]!.id],
  );
  await asOwner(
    'INSERT INTO prepaid_card_shares (workspace_id, card_id, person_id) VALUES ($1, $2, $3)',
    [...w, prepaid.rows[0]!.id, bia.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
     VALUES ($1, $2, $3, '2027-01-20', '2027-01-28') ON CONFLICT DO NOTHING`,
    [...w, card.id, jan.id],
  );
  await asOwner(
    `INSERT INTO agent_grants (workspace_id, user_id, kind, name, scopes, token_hash, expires_at)
     SELECT workspace_id, user_id, 'token', 'Agente', ARRAY['finance:read'], sha256(workspace_id::text::bytea),
            now() + interval '90 days'
       FROM workspace_members WHERE workspace_id = $1 LIMIT 1`,
    w,
  );
  await asOwner(
    `INSERT INTO oauth_codes (code_hash, client_id, client_name, redirect_uri, code_challenge,
                              workspace_id, user_id, scopes, expires_at)
     SELECT sha256(workspace_id::text::bytea), 'x', 'Agente', 'x', 'x', workspace_id, user_id,
            ARRAY['finance:read'], now()
       FROM workspace_members WHERE workspace_id = $1 LIMIT 1`,
    w,
  );
  return { jan, feb, market, deleted };
}
