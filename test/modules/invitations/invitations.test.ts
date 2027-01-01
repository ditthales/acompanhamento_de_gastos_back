import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import type { MemoryMailer } from '../../../src/lib/mailer/memory.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makePerson,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

const BIA = 'bia@exemplo.com';
type User = { id: string };
interface Accepted {
  access: string;
  workspace_id: string | null;
  person_id: string | null;
}
interface Members {
  items: { user_id: string; role: string; person: { id: string } | null }[];
  guests: { user_id: string; email: string | null; person: { id: string; name: string } }[];
}

describe('convites para o espaço (BE-182)', () => {
  let app: App;
  let ana: User;
  let ws: { id: string };
  let person: { id: string };

  const start = async (env = {}) => {
    app = await buildTestApp(env);
    await app.ready();
  };
  beforeEach(async () => {
    await resetDb();
    const owner = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    ana = owner;
    ws = { id: owner.workspaceId };
    await asOwner('UPDATE users SET email_verified_at = now() WHERE id = $1', [ana.id]);
    person = await makePerson(ws, { name: 'Bia' });
    await start();
  });
  afterEach(async () => {
    await app.close();
  });

  const url = (id = '') => `/v1/workspaces/${ws.id}/invitations${id && `/${id}`}`;
  const invite = async (payload: object = {}, user = ana) =>
    app.inject({
      method: 'POST',
      url: url(),
      headers: await login(user),
      payload: { email: BIA, access: 'editor', ...payload },
    });
  const pending = async () =>
    (await app.inject({ url: url(), headers: await login(ana) })).json<{
      items: { id: string; email: string; expired: boolean }[];
    }>().items;
  /** Links dos convites enviados, do primeiro ao último. */
  const tokens = async () => {
    await app.outbox.flush();
    return (app.mailer as MemoryMailer).sent
      .map((m) => /http:\/\/localhost:5173\/convite#token=([\w-]{43})\s/.exec(m.text)?.[1])
      .filter((t) => t !== undefined);
  };
  const inviteToken = async (payload: object = {}) => {
    const res = await invite(payload);
    expect(res.statusCode, res.body).toBe(201);
    return (await tokens()).at(-1)!;
  };
  const preview = (token: string) => app.inject({ url: `/v1/invitations/${token}` });
  const accept = async (token: string, user: User) =>
    app.inject({ method: 'POST', url: `/v1/invitations/${token}`, headers: await login(user) });
  const register = (invite_code: string, email = BIA) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email, password: 'uma-senha-longa', display_name: 'Bia', invite_code },
    });
  const outcome = (res: { statusCode: number; json: () => unknown }) => {
    const { error } = res.json() as {
      error?: { code: string; details?: { issue: string }[] };
    };
    return [res.statusCode, error?.details?.[0]?.issue ?? error?.code];
  };
  const members = async (user = ana) =>
    (
      await app.inject({ url: `/v1/workspaces/${ws.id}/members`, headers: await login(user) })
    ).json<Members>();
  const workspacesOf = async (user: User) =>
    (await app.inject({ url: '/v1/workspaces', headers: await login(user) }))
      .json<{ items: { id: string }[] }>()
      .items.map((w) => w.id);

  it('convida: o link só vai no e-mail, e o convite aparece na lista', async () => {
    const res = await invite({ email: ' BIA@Exemplo.com ', person_id: person.id });
    expect(res.statusCode).toBe(201);
    const body = res.json<{ id: string; created_at: string; expires_at: string }>();
    expect(res.headers.location).toBe(url(body.id));
    expect(body).toMatchObject({
      email: BIA,
      access: 'editor',
      person: { id: person.id, name: 'Bia' },
      invited_by: { user_id: ana.id, name: 'Usuário de teste' },
      expired: false,
    });
    expect(Date.parse(body.expires_at) - Date.parse(body.created_at)).toBe(7 * 86_400_000);
    expect(await pending()).toEqual([body]);

    const [token] = await tokens();
    const mail = (app.mailer as MemoryMailer).sent[0]!;
    expect(mail.to).toBe(BIA);
    expect(mail.subject).toBe('Usuário de teste convidou você para o Tudo Acertado');
    expect(mail.text).toContain('"Minhas finanças"');
    expect(res.body).not.toContain(token);
    const { rows } = await asOwner<{ row: string }>(
      'SELECT i::text AS row FROM workspace_invitations i',
    );
    expect(rows[0]!.row).not.toContain(token);
  });

  describe('cada acesso, com e sem conta', () => {
    const cases = (['editor', 'viewer', 'person'] as const).flatMap((access) =>
      [true, false].map((hasAccount) => [access, hasAccount] as const),
    );
    it.each(cases)('%s, com conta: %s', async (access, hasAccount) => {
      if (!hasAccount) {
        await app.close();
        await start({ REGISTRATION_MODE: 'invite' });
      }
      const existing = hasAccount ? await makeRegisteredUser({ email: BIA }) : undefined;
      const token = await inviteToken({ access, person_id: person.id });
      const seen = await preview(token);
      expect(seen.statusCode).toBe(200);
      expect(seen.json()).toMatchObject({
        inviter_name: 'Usuário de teste',
        workspace_name: 'Minhas finanças',
        email: BIA,
        access,
        has_account: hasAccount,
      });

      let bia: User;
      if (existing) bia = existing;
      else {
        const res = await register(token);
        expect(res.statusCode, res.body).toBe(201);
        const { user } = res.json<{ user: User & { email_verified_at: string | null } }>();
        expect(user.email_verified_at).not.toBeNull();
        bia = user;
        // O cadastro não gasta o convite.
        expect((await preview(token)).statusCode).toBe(200);
      }

      const res = await accept(token, bia);
      expect(res.statusCode, res.body).toBe(200);
      const isMember = access !== 'person';
      expect(res.json<Accepted>()).toEqual({
        access,
        workspace_id: isMember ? ws.id : null,
        person_id: person.id,
      });
      expect((await workspacesOf(bia)).includes(ws.id)).toBe(isMember);

      const list = await members();
      expect(list.items.find((m) => m.user_id === bia.id)).toEqual(
        isMember
          ? expect.objectContaining({ role: access, person: { id: person.id, name: 'Bia' } })
          : undefined,
      );
      expect(list.guests).toEqual(
        isMember
          ? []
          : [
              {
                user_id: bia.id,
                name: hasAccount ? 'Usuário de teste' : 'Bia',
                email: BIA,
                person: { id: person.id, name: 'Bia' },
              },
            ],
      );
      expect(await pending()).toEqual([]);

      const me = await app.inject({ url: '/v1/me', headers: await login(bia) });
      expect(me.json<{ email_verified_at: string | null }>().email_verified_at).not.toBeNull();
    });
  });

  it('quem só vê o que deve não abre nada do espaço, nem lê nada no banco', async () => {
    const bia = await makeRegisteredUser({ email: BIA });
    await accept(await inviteToken({ access: 'person', person_id: person.id }), bia);
    const headers = await login(bia);
    for (const path of ['', '/people', '/members', '/invitations', '/cycles', '/transactions']) {
      const res = await app.inject({ url: `/v1/workspaces/${ws.id}${path}`, headers });
      expect(outcome(res), path).toEqual([404, 'WORKSPACE_NOT_FOUND']);
    }
    const seen = await asAppUser(bia.id, (c) =>
      c.query('SELECT 1 FROM people WHERE workspace_id = $1', [ws.id]),
    );
    expect(seen.rowCount).toBe(0);
  });

  describe('o espaço que abre primeiro', () => {
    const accepted = async () => {
      const bia = await makeRegisteredUser({ email: BIA });
      return { bia, token: await inviteToken() };
    };
    const defaultOf = async (user: User) =>
      (
        await asOwner<{ id: string | null }>(
          'SELECT default_workspace_id AS id FROM users WHERE id = $1',
          [user.id],
        )
      ).rows[0]!.id;

    it('é o do convite, se o próprio está vazio', async () => {
      const { bia, token } = await accepted();
      await accept(token, bia);
      expect(await defaultOf(bia)).toBe(ws.id);
    });

    it('continua o próprio, se já está em uso', async () => {
      const { bia, token } = await accepted();
      await makeAccount({ id: bia.workspaceId }, { name: 'Conta', kind: 'checking' });
      await accept(token, bia);
      expect(await defaultOf(bia)).toBeNull();
    });
  });

  describe('link que não vale', () => {
    let bia: User;
    let token: string;
    beforeEach(async () => {
      bia = await makeRegisteredUser({ email: BIA });
      token = await inviteToken({ access: 'viewer' });
    });
    const expectDead = async () => {
      expect(outcome(await preview(token))).toEqual([400, 'INVALID_TOKEN']);
      expect(outcome(await accept(token, bia))).toEqual([400, 'INVALID_TOKEN']);
    };

    it('encaminhado a outra pessoa: 403, e nada muda', async () => {
      const leo = await makeRegisteredUser({ email: 'leo@exemplo.com' });
      expect(outcome(await accept(token, leo))).toEqual([403, 'INVITATION_EMAIL_MISMATCH']);
      expect((await members()).items).toHaveLength(1);
      expect((await accept(token, bia)).statusCode).toBe(200);
    });

    it('e não serve para cadastrar outro e-mail', async () => {
      await app.close();
      await start({ REGISTRATION_MODE: 'invite' });
      expect(outcome(await register(token, 'leo@exemplo.com'))).toEqual([
        403,
        'REGISTRATION_NOT_ALLOWED',
      ]);
    });

    it('vencido: aparece na lista como vencido', async () => {
      await asOwner('UPDATE workspace_invitations SET expires_at = now()');
      await expectDead();
      expect(await pending()).toMatchObject([{ expired: true }]);
    });

    it('cancelado', async () => {
      const { id } = (await pending())[0]!;
      const cancel = async () =>
        app.inject({ method: 'DELETE', url: url(id), headers: await login(ana) });
      expect((await cancel()).statusCode).toBe(204);
      await expectDead();
      expect(await pending()).toEqual([]);
      expect(outcome(await cancel())).toEqual([404, 'NOT_FOUND']);
    });

    it('reenviar cancela o anterior', async () => {
      const next = await inviteToken({ access: 'editor' });
      await expectDead();
      expect(await pending()).toHaveLength(1);
      expect((await accept(next, bia)).json<Accepted>().access).toBe('editor');
    });

    it('usado: quem aceitou recebe a mesma resposta, até perder o acesso', async () => {
      const first = await accept(token, bia);
      const again = await accept(token, bia);
      expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
      expect(outcome(await accept(token, ana))).toEqual([400, 'INVALID_TOKEN']);
      await app.inject({
        method: 'DELETE',
        url: `/v1/workspaces/${ws.id}/members/${bia.id}`,
        headers: await login(ana),
      });
      await expectDead();
      expect((await members()).items).toHaveLength(1);
    });

    it('inexistente, espaço arquivado, ou quem convidou excluiu a conta', async () => {
      expect(outcome(await preview('x'))).toEqual([400, 'INVALID_TOKEN']);
      await asOwner('UPDATE workspaces SET archived_at = now() WHERE id = $1', [ws.id]);
      await expectDead();
      await asOwner('UPDATE workspaces SET archived_at = NULL');
      expect((await preview(token)).statusCode).toBe(200);
      await asOwner('UPDATE users SET deleted_at = now() WHERE id = $1', [ana.id]);
      await expectDead();
    });

    it('quem convidou deixou de ser dono', async () => {
      const leo = await makeUser();
      await addMember(ws, leo, 'owner');
      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/workspaces/${ws.id}/members/${ana.id}`,
        headers: await login(leo),
        payload: { role: 'editor' },
      });
      expect(res.statusCode).toBe(200);
      await expectDead();
    });
  });

  it('duas aceitações simultâneas: entra uma vez só', async () => {
    const bia = await makeRegisteredUser({ email: BIA });
    const token = await inviteToken({ person_id: person.id });
    const both = await Promise.all([accept(token, bia), accept(token, bia)]);
    expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
    expect((await members()).items.map((m) => m.role)).toEqual(['owner', 'editor']);
  });

  it('dois convites para a mesma pessoa: vale o primeiro aceito', async () => {
    const bia = await makeRegisteredUser({ email: BIA });
    const leo = await makeRegisteredUser({ email: 'leo@exemplo.com' });
    const forBia = await inviteToken({ access: 'person', person_id: person.id });
    const forLeo = await inviteToken({
      email: 'leo@exemplo.com',
      access: 'person',
      person_id: person.id,
    });
    const both = await Promise.all([accept(forBia, bia), accept(forLeo, leo)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect((await members()).guests).toHaveLength(1);
  });

  describe('o que não se convida', () => {
    const refused = async (payload: object, expected: [number, string]) => {
      expect(outcome(await invite(payload))).toEqual(expected);
      expect(await tokens()).toEqual([]);
    };

    it('acesso owner, `person` sem pessoa e e-mail inválido: 400', async () => {
      for (const payload of [{ access: 'owner' }, { access: 'person' }, { email: 'x' }]) {
        expect((await invite(payload)).statusCode).toBe(400);
      }
    });

    it('quem já é membro, ou já vê o que deve', async () => {
      await refused({ email: 'ana@exemplo.com' }, [409, 'ALREADY_MEMBER']);
      const bia = await makeUser({ email: BIA });
      await asOwner('UPDATE people SET linked_user_id = $2 WHERE id = $1', [person.id, bia.id]);
      await refused({ access: 'person', person_id: person.id }, [409, 'ALREADY_MEMBER']);
      // Dar o espaço inteiro a quem só via o que deve pode, e a ligação continua.
      const token = await inviteToken({ access: 'viewer', person_id: person.id });
      expect((await accept(token, bia)).statusCode).toBe(200);
      expect(await members()).toMatchObject({
        items: [{ role: 'owner' }, { role: 'viewer', person: { id: person.id } }],
        guests: [],
      });
    });

    it('pessoa ligada a outro usuário, "eu", arquivada ou de outro espaço', async () => {
      const access = 'person';
      const leo = await makeUser();
      await asOwner('UPDATE people SET linked_user_id = $2 WHERE id = $1', [person.id, leo.id]);
      await refused({ access, person_id: person.id }, [422, 'person_already_linked']);
      await asOwner('UPDATE people SET linked_user_id = NULL, archived_at = now() WHERE id = $1', [
        person.id,
      ]);
      await refused({ access, person_id: person.id }, [422, 'person_archived']);
      const { rows } = await asOwner<{ id: string }>(
        'SELECT id FROM people WHERE workspace_id = $1 AND is_self',
        [ws.id],
      );
      await refused({ access, person_id: rows[0]!.id }, [422, 'self_person']);
      const other = await makeRegisteredUser();
      const outside = await makePerson({ id: other.workspaceId }, { name: 'X' });
      await refused({ access, person_id: outside.id }, [422, 'not_found']);
    });

    it('sem e-mail confirmado', async () => {
      await asOwner('UPDATE users SET email_verified_at = NULL WHERE id = $1', [ana.id]);
      await refused({}, [422, 'email_not_verified']);
    });

    it('com 20 à espera; os vencidos não contam', async () => {
      await asOwner(
        `INSERT INTO workspace_invitations (workspace_id, email, access, token_hash, invited_by, expires_at)
         SELECT $1, n || '@exemplo.com', 'viewer', sha256(n::text::bytea), $2, now() + interval '1 day'
           FROM generate_series(1, 20) n`,
        [ws.id, ana.id],
      );
      await refused({}, [422, 'too_many_invitations']);
      // Reenviar a quem já está na lista não aumenta o total.
      await inviteToken({ email: '1@exemplo.com' });
      await asOwner(
        `UPDATE workspace_invitations SET expires_at = now() WHERE email = '2@exemplo.com'`,
      );
      await inviteToken();
    });
  });

  it('só o owner lista, convida e cancela, na API e no banco', async () => {
    await inviteToken();
    const { id } = (await pending())[0]!;
    const leo = await makeUser();
    await addMember(ws, leo, 'editor');
    const headers = await login(leo);
    expect(outcome(await invite({}, leo))).toEqual([403, 'FORBIDDEN']);
    expect(outcome(await app.inject({ url: url(), headers }))).toEqual([403, 'FORBIDDEN']);
    expect(outcome(await app.inject({ method: 'DELETE', url: url(id), headers }))).toEqual([
      403,
      'FORBIDDEN',
    ]);
    const seen = await asAppUser(leo.id, (c) => c.query('SELECT 1 FROM workspace_invitations'));
    expect(seen.rowCount).toBe(0);
    await expect(
      asAppUser(leo.id, (c) =>
        c.query(
          `INSERT INTO workspace_invitations (workspace_id, email, access, token_hash, invited_by, expires_at)
           VALUES ($1, 'leo@exemplo.com', 'editor', '\\x02', $2, now() + interval '1 day')`,
          [ws.id, leo.id],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('o dono tira quem só via o que deve', async () => {
    const bia = await makeRegisteredUser({ email: BIA });
    await accept(await inviteToken({ access: 'person', person_id: person.id }), bia);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${ws.id}/members/${bia.id}`,
      headers: await login(ana),
    });
    expect(res.statusCode).toBe(204);
    expect((await members()).guests).toEqual([]);
  });

  it('a entrada fica no histórico, em nome de quem aceitou', async () => {
    const bia = await makeRegisteredUser({ email: BIA });
    await accept(await inviteToken(), bia);
    const { rows } = await asOwner(
      `SELECT user_id, source, after ->> 'role' AS role FROM audit_log
        WHERE table_name = 'workspace_members' AND workspace_id = $1`,
      [ws.id],
    );
    expect(rows).toEqual([{ user_id: bia.id, source: 'app', role: 'editor' }]);
  });

  it('a resposta não diz a quem convida se o e-mail tem conta', async () => {
    const without = await invite();
    await makeUser({ email: BIA });
    const withAccount = await invite();
    const shape = (r: { statusCode: number; json: () => object }) => [
      r.statusCode,
      Object.keys(r.json()),
    ];
    expect(shape(withAccount)).toEqual(shape(without));
  });
});
