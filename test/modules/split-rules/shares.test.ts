import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { computeShares, replaceShares } from '../../../src/modules/split-rules/shares.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

interface PreviewBody {
  amount_cents: number;
  shares: { person_id: string; person_name: string; is_self: boolean; amount_cents: number }[];
  my_amount_cents: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

/** Ana ("eu"), a parceira e a mãe; regra do casal 60/40 por renda e "100% Mãe". */
async function setup() {
  const ana = await makeRegisteredUser();
  const ws = { id: ana.workspaceId };
  const { rows } = await asOwner<{ id: string }>(
    `UPDATE people SET name = 'Ana' WHERE workspace_id = $1 AND is_self RETURNING id`,
    [ws.id],
  );
  const selfId = rows[0]!.id;
  const parceira = await makePerson(ws, { name: 'Parceira' });
  const mae = await makePerson(ws, { name: 'Mãe' });
  const casal = await makeSplitRule(ws, {
    name: 'Casal',
    method: 'income_proportional',
    participants: [
      { person_id: selfId, income_cents: 900000 },
      { person_id: parceira.id, income_cents: 600000 },
    ],
  });
  const cemMae = await makeSplitRule(ws, {
    name: '100% Mãe',
    method: 'percent',
    participants: [{ person_id: mae.id, percent: 100 }],
  });
  return { ana, ws, selfId, parceira, mae, casal, cemMae };
}

describe('serviço de partes (BE-045)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  const shares = async (transactionId: string) => {
    const { rows } = await asOwner<{ person_id: string; amount_cents: string }>(
      `SELECT person_id, amount_cents FROM transaction_shares WHERE transaction_id = $1
        ORDER BY amount_cents`,
      [transactionId],
    );
    return rows.map((r) => [r.person_id, Number(r.amount_cents)]);
  };

  it('computeShares: 10001 pela regra 60/40 → parceira 4000, eu 6001', async () => {
    const { ana, parceira, casal } = await setup();

    const result = await asAppUser(ana.id, (tx) =>
      computeShares(tx, ana.workspaceId, 10001, casal.id),
    );

    expect(result).toEqual({
      others: [{ personId: parceira.id, amountCents: 4000 }],
      myAmountCents: 6001,
    });
  });

  it('sem mim na regra: a diferença fica com os outros, e a prévia é igual à gravação (BE-131)', async () => {
    const { ana, ws, selfId, parceira, mae } = await setup();
    const rule = await makeSplitRule(ws, {
      name: 'Só elas',
      method: 'percent',
      participants: [
        { person_id: selfId, percent: 0 },
        { person_id: parceira.id, percent: 50 },
        { person_id: mae.id, percent: 50 },
      ],
    });
    const cycle = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const app = await buildTestApp();
    try {
      for (const amount of [1, 10001, -1, -10001]) {
        const t = await makeTransaction(ws, { cycle, amount_cents: amount });
        await asAppUser(ana.id, async (tx) => {
          await replaceShares(tx, ana.workspaceId, t.id, amount, rule.id);
          await tx.query('COMMIT');
        });
        const res = await app.inject({
          method: 'GET',
          url: `/v1/workspaces/${ana.workspaceId}/split-rules/${rule.id}/preview?amount_cents=${amount}`,
          headers: await login(ana),
        });
        const preview = res.json<{
          my_amount_cents: number;
          shares: { person_id: string; is_self: boolean; amount_cents: number }[];
        }>();
        expect(preview.my_amount_cents).toBe(0);
        expect(Object.fromEntries(await shares(t.id))).toEqual(
          Object.fromEntries(
            preview.shares
              .filter((s) => !s.is_self && s.amount_cents !== 0)
              .map((s) => [s.person_id, s.amount_cents]),
          ),
        );
        // Mãe vem antes de Parceira na ordem da regra: no empate, a diferença sai da parte dela.
        const parts = preview.shares.map((s) => s.amount_cents);
        expect(parts.map(Math.abs)).toEqual(Math.abs(amount) === 1 ? [0, 0, 1] : [0, 5000, 5001]);
      }
    } finally {
      await app.close();
    }
  });

  it('computeShares: regra inexistente → 422 INVALID_REFERENCE', async () => {
    const { ana } = await setup();

    await expect(
      asAppUser(ana.id, (tx) => computeShares(tx, ana.workspaceId, 100, randomUUID())),
    ).rejects.toMatchObject({
      status: 422,
      code: 'INVALID_REFERENCE',
      details: [{ field: 'split_rule_id', issue: 'not_found' }],
    });
  });

  it('replaceShares grava só as partes dos outros e troca as anteriores', async () => {
    const { ana, ws, parceira, mae, casal, cemMae } = await setup();
    const cycle = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const t = await makeTransaction(ws, { cycle, amount_cents: 10005, split_rule_id: casal.id });

    // replaceShares roda como app_user, com RLS; asAppUser faz ROLLBACK, então gravamos com COMMIT.
    const run = (fn: Parameters<typeof asAppUser>[1]) =>
      asAppUser(ana.id, async (tx) => {
        await fn(tx);
        await tx.query('COMMIT');
      });

    await run((tx) => replaceShares(tx, ana.workspaceId, t.id, 10005, casal.id));
    expect(await shares(t.id)).toEqual([[parceira.id, 4002]]);

    await run((tx) => replaceShares(tx, ana.workspaceId, t.id, 7990, cemMae.id));
    expect(await shares(t.id)).toEqual([[mae.id, 7990]]);

    await run((tx) =>
      replaceShares(tx, ana.workspaceId, t.id, 1000, null, [
        { personId: parceira.id, amountCents: 300 },
        { personId: mae.id, amountCents: 0 },
      ]),
    );
    expect(await shares(t.id)).toEqual([[parceira.id, 300]]);

    await run((tx) => replaceShares(tx, ana.workspaceId, t.id, 1000, null));
    expect(await shares(t.id)).toEqual([]);
  });

  it('só shares.ts grava em transaction_shares (sem cópia de lógica)', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts')) files.push(full);
      }
    };
    walk(path.join(root, 'src'));

    const writers = files
      .filter((f) => /INSERT\s+INTO\s+transaction_shares/i.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(root, f));

    expect(writers).toEqual(['src/modules/split-rules/shares.ts']);
  });
});

describe('GET {ws}/split-rules/{id}/preview (BE-045)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const preview = async (user: { id: string }, workspaceId: string, id: string, query: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/split-rules/${id}/preview${query}`,
      headers: await login(user),
    });

  it('amount_cents=10001 com 60/40 → parceira 4000, eu 6001', async () => {
    const { ana, selfId, parceira, casal } = await setup();

    const res = await preview(ana, ana.workspaceId, casal.id, '?amount_cents=10001');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      amount_cents: 10001,
      shares: [
        { person_id: selfId, person_name: 'Ana', is_self: true, amount_cents: 6001 },
        { person_id: parceira.id, person_name: 'Parceira', is_self: false, amount_cents: 4000 },
      ],
      my_amount_cents: 6001,
    });
  });

  it('estorno negativo e parte 0 aparecem; "100% Mãe" deixa 0 para "eu"', async () => {
    const { ana, ws, selfId, parceira, mae, casal, cemMae } = await setup();
    const tres = await makeSplitRule(ws, {
      name: 'Três',
      method: 'equal',
      participants: [{ person_id: selfId }, { person_id: parceira.id }, { person_id: mae.id }],
    });

    const estorno = await preview(ana, ana.workspaceId, casal.id, '?amount_cents=-5000');
    expect(estorno.json<PreviewBody>().shares.map((s) => s.amount_cents)).toEqual([-3000, -2000]);

    const um = await preview(ana, ana.workspaceId, tres.id, '?amount_cents=1');
    expect(um.json<PreviewBody>().shares.map((s) => [s.person_name, s.amount_cents])).toEqual([
      ['Ana', 1],
      ['Mãe', 0],
      ['Parceira', 0],
    ]);

    const mae7990 = await preview(ana, ana.workspaceId, cemMae.id, '?amount_cents=7990');
    expect(mae7990.json<PreviewBody>()).toEqual({
      amount_cents: 7990,
      shares: [{ person_id: mae.id, person_name: 'Mãe', is_self: false, amount_cents: 7990 }],
      my_amount_cents: 0,
    });
  });

  it.each(['', '?amount_cents=0', '?amount_cents=1.5', '?amount_cents=abc', '?amount_cents=1&x=2'])(
    'query %s → 400 VALIDATION_ERROR',
    async (query) => {
      const { ana, casal } = await setup();

      const res = await preview(ana, ana.workspaceId, casal.id, query);

      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    },
  );

  it('regra de outro workspace ou inexistente → 404 NOT_FOUND', async () => {
    const { ana } = await setup();
    const bruno = await makeUser();
    const other = await makeWorkspace(bruno, 'Outro');
    const pessoa = await makePerson(other, { name: 'Pessoa' });
    const alheia = await makeSplitRule(other, {
      name: 'Do outro',
      method: 'equal',
      participants: [{ person_id: pessoa.id }],
    });

    for (const id of [alheia.id, randomUUID()]) {
      const res = await preview(ana, ana.workspaceId, id, '?amount_cents=100');
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
  });

  it('viewer pré-visualiza; não membro recebe 404 WORKSPACE_NOT_FOUND', async () => {
    const { ana, ws, casal } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const stranger = await makeUser();

    expect((await preview(viewer, ana.workspaceId, casal.id, '?amount_cents=100')).statusCode).toBe(
      200,
    );
    const res = await preview(stranger, ana.workspaceId, casal.id, '?amount_cents=100');
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
