import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Suggestion {
  cycle: { id: string; label: string; reference_month: string; status: string } | null;
  reference_month: string;
  reason: string;
}

describe('GET {ws}/cycles/suggest (BE-051)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const suggest = async (user: { id: string }, workspaceId: string, query: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/cycles/suggest${query}`,
      headers: await login(user),
    });

  /** Workspace com os ciclos dez-26-jan-27 (05/12 a 04/01, aberto) e jan-fev-27 (05/01 a 04/02). */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
      label: 'dez-26-jan-27',
    });
    const jan = await makeCycle(ws, {
      start_date: '2027-01-05',
      end_date: '2027-02-04',
      label: 'jan-fev-27',
    });
    return { ana, ws, dec, jan };
  };

  it('data no meio do ciclo, sem conta: date_in_cycle', async () => {
    const { ana, dec } = await setup();

    const res = await suggest(ana, ana.workspaceId, '?date=2026-12-20');

    expect(res.statusCode).toBe(200);
    expect(res.json<Suggestion>()).toEqual({
      cycle: { id: dec.id, label: 'dez-26-jan-27', reference_month: '2026-12-01', status: 'open' },
      reference_month: '2026-12-01',
      reason: 'date_in_cycle',
    });
  });

  it('bordas do ciclo: start_date e end_date contam como dentro', async () => {
    const { ana, dec, jan } = await setup();

    const first = (await suggest(ana, ana.workspaceId, '?date=2026-12-05')).json<Suggestion>();
    expect(first.cycle?.id).toBe(dec.id);
    const last = (await suggest(ana, ana.workspaceId, '?date=2027-01-04')).json<Suggestion>();
    expect(last.cycle?.id).toBe(dec.id);
    const next = (await suggest(ana, ana.workspaceId, '?date=2027-01-05')).json<Suggestion>();
    expect(next.cycle?.id).toBe(jan.id);
  });

  it('cartão com fechamento dia 3: 03/01 fica no ciclo, 04/01 vai para o seguinte', async () => {
    const { ana, ws, dec, jan } = await setup();
    const card = await makeAccount(ws, { kind: 'credit_card', closing_day: 3, due_day: 4 });

    const onClosing = (
      await suggest(ana, ana.workspaceId, `?date=2027-01-03&account_id=${card.id}`)
    ).json<Suggestion>();
    expect(onClosing).toMatchObject({ reason: 'date_in_cycle', reference_month: '2026-12-01' });
    expect(onClosing.cycle?.id).toBe(dec.id);

    const after = await suggest(ana, ana.workspaceId, `?date=2027-01-04&account_id=${card.id}`);
    expect(after.statusCode).toBe(200);
    expect(after.json<Suggestion>()).toEqual({
      cycle: { id: jan.id, label: 'jan-fev-27', reference_month: '2027-01-01', status: 'planned' },
      reference_month: '2027-01-01',
      reason: 'after_card_closing',
    });
  });

  it('usa o fechamento gravado na fatura quando ela existe', async () => {
    const { ana, ws, dec, jan } = await setup();
    const card = await makeAccount(ws, { kind: 'credit_card', closing_day: 3, due_day: 10 });
    // Fatura com fechamento diferente do calculado (dia 3): 2026-12-28.
    await asOwner(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
       VALUES ($1, $2, $3, '2026-12-28', '2027-01-10')`,
      [ws.id, card.id, dec.id],
    );

    const res = (
      await suggest(ana, ana.workspaceId, `?date=2026-12-29&account_id=${card.id}`)
    ).json<Suggestion>();

    expect(res.reason).toBe('after_card_closing');
    expect(res.cycle?.id).toBe(jan.id);
  });

  it('compra depois do fechamento sem ciclo seguinte: cycle null com o mês esperado', async () => {
    const { ana, ws } = await setup();
    const card = await makeAccount(ws, { kind: 'credit_card', closing_day: 1, due_day: 4 });

    const res = (
      await suggest(ana, ana.workspaceId, `?date=2027-02-03&account_id=${card.id}`)
    ).json<Suggestion>();

    expect(res).toEqual({
      cycle: null,
      reference_month: '2027-02-01',
      reason: 'after_card_closing',
    });
  });

  describe('ciclo do salário, 28/12 a 27/01 (BE-155)', () => {
    /** Só o ciclo de dezembro, ou também o de janeiro (28/01 a 27/02). */
    const salary = async (withNext: boolean) => {
      const ana = await makeRegisteredUser();
      const ws = { id: ana.workspaceId };
      const dec = await makeCycle(ws, {
        start_date: '2026-12-28',
        end_date: '2027-01-27',
        status: 'open',
      });
      const jan = withNext
        ? await makeCycle(ws, { start_date: '2027-01-28', end_date: '2027-02-27' })
        : null;
      const ask = async (date: string, closing_day: number | null, due_day: number) => {
        const card = await makeAccount(ws, {
          name: `${date} ${closing_day} ${due_day}`,
          kind: 'credit_card',
          closing_day,
          due_day,
        });
        const res = await suggest(ana, ws.id, `?date=${date}&account_id=${card.id}`);
        expect(res.statusCode).toBe(200);
        const { cycle, reference_month, reason } = res.json<Suggestion>();
        return [cycle?.id ?? null, reference_month, reason];
      };
      return { dec, jan, ask };
    };

    it('antes do ciclo, na fatura que vence nele: esse ciclo', async () => {
      const { dec, ask } = await salary(true);
      const want = [dec.id, '2026-12-01', 'after_card_closing'];
      expect(await ask('2026-12-24', 26, 5)).toEqual(want);
      expect(await ask('2026-11-27', 26, 5)).toEqual(want);
    });

    it('já vencia antes do primeiro ciclo: cycle null com o mês anterior', async () => {
      const { ask } = await salary(true);
      expect(await ask('2026-11-26', 26, 5)).toEqual([null, '2026-11-01', 'no_cycle_for_date']);
      expect(await ask('2026-12-20', null, 5)).toEqual([null, '2026-11-01', 'no_cycle_for_date']);
    });

    it('dentro do ciclo: depois do fechamento, vai para o seguinte', async () => {
      const { dec, jan, ask } = await salary(true);
      expect(await ask('2026-12-28', 28, 5)).toEqual([dec.id, '2026-12-01', 'date_in_cycle']);
      expect(await ask('2026-12-29', 28, 5)).toEqual([jan!.id, '2027-01-01', 'after_card_closing']);
      expect(await ask('2027-01-10', null, 5)).toEqual([dec.id, '2026-12-01', 'date_in_cycle']);
    });

    it('a fatura seguinte já fechou antes de o ciclo dela começar: pula um ciclo', async () => {
      const { jan, ask } = await salary(true);
      expect(await ask('2027-01-26', 26, 5)).toEqual([jan!.id, '2027-01-01', 'after_card_closing']);
      expect(await ask('2027-01-27', 26, 5)).toEqual([null, '2027-02-01', 'after_card_closing']);
    });

    it('sem o ciclo seguinte: cycle null com o mês dele', async () => {
      const { ask } = await salary(false);
      expect(await ask('2026-12-29', 28, 5)).toEqual([null, '2027-01-01', 'after_card_closing']);
      expect(await ask('2027-01-27', 26, 5)).toEqual([null, '2027-02-01', 'after_card_closing']);
      expect(await ask('2027-02-02', 26, 5)).toEqual([null, '2027-02-01', 'no_cycle_for_date']);
    });
  });

  it('data sem ciclo: cycle null, no_cycle_for_date, dia 1 do mês da data', async () => {
    const { ana } = await setup();

    const res = await suggest(ana, ana.workspaceId, '?date=2027-03-15');

    expect(res.statusCode).toBe(200);
    expect(res.json<Suggestion>()).toEqual({
      cycle: null,
      reference_month: '2027-03-01',
      reason: 'no_cycle_for_date',
    });
  });

  it('conta corrente ignora o fechamento: 04/01 fica no ciclo base', async () => {
    const { ana, ws, dec } = await setup();
    const checking = await makeAccount(ws, { kind: 'checking' });

    const res = (
      await suggest(ana, ana.workspaceId, `?date=2027-01-04&account_id=${checking.id}`)
    ).json<Suggestion>();

    expect(res.reason).toBe('date_in_cycle');
    expect(res.cycle?.id).toBe(dec.id);
  });

  it('account_id de outro workspace dá 422 INVALID_REFERENCE', async () => {
    const { ana } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeAccount(
      { id: bia.workspaceId },
      { kind: 'credit_card', closing_day: 3 },
    );

    const res = await suggest(ana, ana.workspaceId, `?date=2026-12-20&account_id=${other.id}`);

    expect(res.statusCode).toBe(422);
    expect(res.json<{ error: { code: string; details: unknown[] } }>().error).toMatchObject({
      code: 'INVALID_REFERENCE',
      details: [{ field: 'account_id', issue: 'not_found' }],
    });
  });

  it('validação: date obrigatória e válida, account_id UUID, sem parâmetros extras', async () => {
    const { ana } = await setup();

    for (const q of [
      '',
      '?date=2026-02-30',
      '?date=20-12-2026',
      '?date=2026-12-20&account_id=abc',
      '?date=2026-12-20&foo=1',
    ]) {
      const res = await suggest(ana, ana.workspaceId, q);
      expect(res.statusCode, q).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('viewer pode consultar; quem não é membro recebe 404', async () => {
    const { ana, ws } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const stranger = await makeUser();

    expect((await suggest(viewer, ana.workspaceId, '?date=2026-12-20')).statusCode).toBe(200);
    const res = await suggest(stranger, ana.workspaceId, '?date=2026-12-20');
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
