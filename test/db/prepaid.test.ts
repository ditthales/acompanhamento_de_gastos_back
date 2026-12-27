import { beforeEach, describe, expect, it } from 'vitest';
import { asOwner, resetDb } from '../helpers/db.js';
import { makeUser, makeWorkspace } from '../helpers/factories.js';

describe('tabelas de cartões pré-pagos (BE-204)', () => {
  let ws: { id: string };
  let card: string;

  beforeEach(async () => {
    await resetDb();
    ws = await makeWorkspace(await makeUser());
    card = await addCard();
  });

  const addCard = async (topup: number | null = null, day: number | null = null, name = 'Vale') =>
    (
      await asOwner<{ id: string }>(
        `INSERT INTO prepaid_cards (workspace_id, name, topup_cents, topup_day)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [ws.id, name, topup, day],
      )
    ).rows[0]!.id;
  const addMovement = (kind: string, cents: number, workspace = ws.id) =>
    asOwner(
      `INSERT INTO prepaid_movements (workspace_id, card_id, kind, amount_cents, occurred_on)
       VALUES ($1, $2, $3, $4, '2026-12-27')`,
      [workspace, card, kind, cents],
    );

  it('recusa recarga pela metade, sinal trocado, segunda abertura e cartão de outro espaço', async () => {
    const check = { code: '23514' };
    await expect(addCard(100, null, 'A')).rejects.toMatchObject(check);
    await expect(addCard(100, 32, 'B')).rejects.toMatchObject(check);
    await expect(addMovement('topup', -1)).rejects.toMatchObject(check);
    await expect(addMovement('spend', 1)).rejects.toMatchObject(check);
    await expect(addMovement('outro', 1)).rejects.toMatchObject(check);

    await addMovement('opening', 0);
    await expect(addMovement('opening', 0)).rejects.toMatchObject({ code: '23505' });

    const other = await makeWorkspace(await makeUser());
    await expect(addMovement('spend', -1, other.id)).rejects.toMatchObject({ code: '23503' });
  });
});
