import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb, asOwnerUnguarded } from '../../helpers/db.js';
import { addMember, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; split_rule_ids?: string[] }[] };
}

interface PersonItem {
  id: string;
  name: string;
  archived_at: string | null;
}

describe('DELETE {ws}/people/{id} (BE-026)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const del = async (user: { id: string }, workspaceId: string, id: string, query = '') =>
    app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${workspaceId}/people/${id}${query}`,
      headers: await login(user),
    });

  const list = async (user: { id: string }, workspaceId: string) => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/people`,
      headers: await login(user),
    });
    return res.json<{ items: PersonItem[] }>().items.map((p) => p.name);
  };

  const insertPerson = async (workspaceId: string, name: string, archived = false) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO people (workspace_id, name, archived_at)
       VALUES ($1, $2, CASE WHEN $3 THEN now() - interval '1 day' END) RETURNING id`,
      [workspaceId, name, archived],
    );
    return rows[0]!.id;
  };

  const selfId = async (workspaceId: string) => {
    const { rows } = await asOwner<{ id: string }>(
      `SELECT id FROM people WHERE workspace_id = $1 AND is_self`,
      [workspaceId],
    );
    return rows[0]!.id;
  };

  const archivedAt = async (id: string) => {
    const { rows } = await asOwner<{ archived_at: Date | null }>(
      `SELECT archived_at FROM people WHERE id = $1`,
      [id],
    );
    return rows[0]!.archived_at;
  };

  /** Regra de divisão igualitária com os participantes dados (BE-040 ainda não existe). */
  const insertRule = async (workspaceId: string, personIds: string[], archived = false) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO split_rules (workspace_id, name, method, archived_at)
       VALUES ($1, 'Casal', 'equal', CASE WHEN $2 THEN now() END) RETURNING id`,
      [workspaceId, archived],
    );
    const ruleId = rows[0]!.id;
    await asOwner(
      `INSERT INTO split_rule_participants (workspace_id, split_rule_id, person_id)
       SELECT $1, $2, unnest($3::uuid[])`,
      [workspaceId, ruleId, personIds],
    );
    return ruleId;
  };

  const archiveRule = (ruleId: string) =>
    asOwner(`UPDATE split_rules SET archived_at = now() WHERE id = $1`, [ruleId]);

  const addCycle = async (workspaceId: string, month: string) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status)
       VALUES ($1, $2::text, $2::date, $2::date, ($2::date + interval '1 month - 1 day')::date, 'closed')
       RETURNING id`,
      [workspaceId, month],
    );
    return rows[0]!.id;
  };

  /** Lançamento com uma parte de `cents` atribuída à pessoa: ela passa a me dever `cents`. */
  const addShare = async (
    workspaceId: string,
    cycleId: string,
    personId: string,
    cents: number,
  ) => {
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents, occurred_on)
       VALUES ($1, $2, 'expense', 'Mercado', $3, '2026-11-10') RETURNING id`,
      [workspaceId, cycleId, Math.abs(cents)],
    );
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [workspaceId, rows[0]!.id, personId, cents],
    );
  };

  /** Acerto: a pessoa me passou `cents` (reduz o saldo dela). */
  const addSettlement = (workspaceId: string, cycleId: string, personId: string, cents: number) =>
    asOwnerUnguarded(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, $4, '2026-11-20')`,
      [workspaceId, personId, cycleId, cents],
    );

  it('arquiva "Mãe" sem regra nem saldo: 204, sem corpo, e ela some da lista', async () => {
    const ana = await makeRegisteredUser();
    const mae = await insertPerson(ana.workspaceId, 'Mãe');

    const res = await del(ana, ana.workspaceId, mae);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await archivedAt(mae)).toBeInstanceOf(Date);
    expect(await list(ana, ana.workspaceId)).not.toContain('Mãe');
  });

  it('"eu": 422 BUSINESS_RULE com issue self_person, e continua ativa', async () => {
    const ana = await makeRegisteredUser();
    const self = await selfId(ana.workspaceId);

    const res = await del(ana, ana.workspaceId, self);

    expect(res.statusCode).toBe(422);
    const body = res.json<ErrorBody>();
    expect(body.error.code).toBe('BUSINESS_RULE');
    expect(body.error.details?.[0]?.issue).toBe('self_person');
    expect(await archivedAt(self)).toBeNull();
  });

  it('pessoa em regra ativa: 422 used_in_split_rule com o id; arquivada a regra, 204', async () => {
    const ana = await makeRegisteredUser();
    const self = await selfId(ana.workspaceId);
    const parceira = await insertPerson(ana.workspaceId, 'Parceira');
    const rule = await insertRule(ana.workspaceId, [self, parceira]);

    const res = await del(ana, ana.workspaceId, parceira);

    expect(res.statusCode).toBe(422);
    const body = res.json<ErrorBody>();
    expect(body.error.code).toBe('BUSINESS_RULE');
    expect(body.error.details).toEqual([{ issue: 'used_in_split_rule', split_rule_ids: [rule] }]);
    expect(await archivedAt(parceira)).toBeNull();

    await archiveRule(rule);
    const again = await del(ana, ana.workspaceId, parceira);
    expect(again.statusCode).toBe(204);
    expect(await archivedAt(parceira)).toBeInstanceOf(Date);
  });

  it('regra arquivada não bloqueia', async () => {
    const ana = await makeRegisteredUser();
    const pai = await insertPerson(ana.workspaceId, 'Pai');
    await insertRule(ana.workspaceId, [pai], true);

    const res = await del(ana, ana.workspaceId, pai);

    expect(res.statusCode).toBe(204);
  });

  it('dry_run com saldo de R$ 150,00: 200 sem arquivar; depois o DELETE real dá 204', async () => {
    const ana = await makeRegisteredUser();
    const mae = await insertPerson(ana.workspaceId, 'Mãe');
    const nov = await addCycle(ana.workspaceId, '2026-11-01');
    await addShare(ana.workspaceId, nov, mae, 15000);

    const res = await del(ana, ana.workspaceId, mae, '?dry_run=true');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ open_balance_cents: 15000, split_rules: [] });
    expect(await archivedAt(mae)).toBeNull();
    expect(await list(ana, ana.workspaceId)).toContain('Mãe');

    const real = await del(ana, ana.workspaceId, mae);
    expect(real.statusCode).toBe(204);
    expect(await archivedAt(mae)).toBeInstanceOf(Date);
  });

  it('dry_run soma os ciclos (com acertos) e lista as regras ativas', async () => {
    const ana = await makeRegisteredUser();
    const parceira = await insertPerson(ana.workspaceId, 'Parceira');
    const out = await addCycle(ana.workspaceId, '2026-10-01');
    const nov = await addCycle(ana.workspaceId, '2026-11-01');
    await addShare(ana.workspaceId, out, parceira, 10000);
    await addSettlement(ana.workspaceId, out, parceira, 4000);
    await addShare(ana.workspaceId, nov, parceira, -2500);
    const r1 = await insertRule(ana.workspaceId, [parceira]);
    await insertRule(ana.workspaceId, [parceira], true);

    const res = await del(ana, ana.workspaceId, parceira, '?dry_run=true');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ open_balance_cents: 3500, split_rules: [r1] });
  });

  it('dry_run para "eu" devolve os dados (quem recusa é o DELETE real)', async () => {
    const ana = await makeRegisteredUser();
    const self = await selfId(ana.workspaceId);

    const res = await del(ana, ana.workspaceId, self, '?dry_run=true');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ open_balance_cents: 0, split_rules: [] });
    expect(await archivedAt(self)).toBeNull();
  });

  it('dry_run=false arquiva normalmente', async () => {
    const ana = await makeRegisteredUser();
    const mae = await insertPerson(ana.workspaceId, 'Mãe');

    const res = await del(ana, ana.workspaceId, mae, '?dry_run=false');

    expect(res.statusCode).toBe(204);
    expect(await archivedAt(mae)).toBeInstanceOf(Date);
  });

  it('já arquivada: 204 e o archived_at original é mantido', async () => {
    const ana = await makeRegisteredUser();
    const tio = await insertPerson(ana.workspaceId, 'Tio', true);
    const before = await archivedAt(tio);

    const res = await del(ana, ana.workspaceId, tio);

    expect(res.statusCode).toBe(204);
    expect(await archivedAt(tio)).toEqual(before);
  });

  it('pessoa inexistente: 404 NOT_FOUND (também com dry_run)', async () => {
    const ana = await makeRegisteredUser();

    const res = await del(ana, ana.workspaceId, randomUUID());
    const dry = await del(ana, ana.workspaceId, randomUUID(), '?dry_run=true');

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    expect(dry.statusCode).toBe(404);
  });

  it('pessoa de outro workspace: 404 NOT_FOUND e nada muda', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const delaMae = await insertPerson(bia.workspaceId, 'Mãe');

    const res = await del(ana, ana.workspaceId, delaMae);

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    expect(await archivedAt(delaMae)).toBeNull();
  });

  it('id inválido ou dry_run inválido ou query desconhecida: 400 VALIDATION_ERROR', async () => {
    const ana = await makeRegisteredUser();
    const mae = await insertPerson(ana.workspaceId, 'Mãe');

    const badId = await del(ana, ana.workspaceId, 'nao-e-uuid');
    const badDry = await del(ana, ana.workspaceId, mae, '?dry_run=sim');
    const unknown = await del(ana, ana.workspaceId, mae, '?force=true');

    for (const res of [badId, badDry, unknown]) {
      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    }
    expect(await archivedAt(mae)).toBeNull();
  });

  it('editor pode arquivar', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');
    const mae = await insertPerson(ana.workspaceId, 'Mãe');

    const res = await del(bia, ana.workspaceId, mae);

    expect(res.statusCode).toBe(204);
  });

  it('viewer: 403 FORBIDDEN (também no dry_run); não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    const caio = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'viewer');
    const mae = await insertPerson(ana.workspaceId, 'Mãe');

    const viewer = await del(bia, ana.workspaceId, mae);
    const viewerDry = await del(bia, ana.workspaceId, mae, '?dry_run=true');
    const outsider = await del(caio, ana.workspaceId, mae);

    expect(viewer.statusCode).toBe(403);
    expect(viewer.json<ErrorBody>().error.code).toBe('FORBIDDEN');
    expect(viewerDry.statusCode).toBe(403);
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
    expect(await archivedAt(mae)).toBeNull();
  });

  it('o histórico continua: a pessoa arquivada aparece com include_archived e mantém o saldo', async () => {
    const ana = await makeRegisteredUser();
    const mae = await insertPerson(ana.workspaceId, 'Mãe');
    const nov = await addCycle(ana.workspaceId, '2026-11-01');
    await addShare(ana.workspaceId, nov, mae, 15000);

    expect((await del(ana, ana.workspaceId, mae)).statusCode).toBe(204);

    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/people?include_archived=true`,
      headers: await login(ana),
    });
    const item = res
      .json<{ items: (PersonItem & { balance_cents: number })[] }>()
      .items.find((p) => p.id === mae);
    expect(item?.archived_at).not.toBeNull();
    expect(item?.balance_cents).toBe(15000);
  });
});
