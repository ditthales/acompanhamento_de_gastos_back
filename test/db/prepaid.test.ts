import { beforeEach, describe, expect, it } from 'vitest';
import { asAppUser, asOwner, resetDb } from '../helpers/db.js';
import { makePerson, makeUser, makeWorkspace } from '../helpers/factories.js';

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

  describe('desligar a pessoa apaga o compartilhamento (BE-205)', () => {
    let owner: { id: string };
    let bia: { id: string };
    let person: { id: string };

    beforeEach(async () => {
      owner = await makeUser();
      ws = await makeWorkspace(owner);
      card = await addCard();
      bia = await makeUser({ email: 'bia@exemplo.com' });
      person = await makePerson(ws, { name: 'Bia' });
      const other = await makePerson(ws, { name: 'Leo' });
      await link(person, bia);
      await link(other, await makeUser());
      for (const { id } of [person, other]) {
        await asOwner(
          'INSERT INTO prepaid_card_shares (workspace_id, card_id, person_id) VALUES ($1, $2, $3)',
          [ws.id, card, id],
        );
      }
    });

    const link = (who: { id: string }, user: { id: string }) =>
      asOwner('UPDATE people SET linked_user_id = $2 WHERE id = $1', [who.id, user.id]);
    /** Quem ainda vê o cartão. O do Leo nunca muda. */
    const shared = async () =>
      (
        await asOwner<{ name: string }>(
          `SELECT p.name FROM prepaid_card_shares s JOIN people p ON p.id = s.person_id ORDER BY 1`,
        )
      ).rows.map((r) => r.name);

    it('mudar outra coisa no cadastro não apaga', async () => {
      await asOwner(
        `UPDATE people SET name = 'Bia B.', linked_user_id = linked_user_id
                      WHERE id = $1`,
        [person.id],
      );
      expect(await shared()).toEqual(['Bia B.', 'Leo']);
    });

    it('remove_member', async () => {
      await asAppUser(owner.id, async (tx) => {
        await tx.query('SELECT remove_member($1, $2)', [ws.id, bia.id]);
        const { rows } = await tx.query<{ person_id: string }>(
          'SELECT person_id FROM prepaid_card_shares',
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]!.person_id).not.toBe(person.id);
      });
    });

    it('accept_invitation, ao passar para outro cadastro', async () => {
      const second = await makePerson(ws, { name: 'Bia de novo' });
      await asOwner(
        `INSERT INTO workspace_invitations (workspace_id, email, access, person_id, token_hash,
                                            invited_by, expires_at)
         VALUES ($1, 'bia@exemplo.com', 'person', $2, sha256('x'), $3, now() + interval '1 day')`,
        [ws.id, second.id, owner.id],
      );
      await asAppUser(bia.id, async (tx) => {
        const { rows } = await tx.query(`SELECT outcome FROM accept_invitation(sha256('x'))`);
        expect(rows).toEqual([{ outcome: 'ok' }]);
        for (const { id } of [person, second]) {
          expect((await tx.query('SELECT 1 FROM my_prepaid_cards($1)', [id])).rowCount).toBe(0);
        }
      });
    });

    it('excluir a conta da pessoa', async () => {
      await asOwner('DELETE FROM users WHERE id = $1', [bia.id]);
      expect(await shared()).toEqual(['Leo']);
    });
  });
});
