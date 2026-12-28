// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { withAnonTx, type Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import {
  dummyPasswordHash,
  hashPassword,
  needsRehash,
  verifyPassword,
} from '../../lib/password.js';
import { sendVerificationEmail } from './email-verification.js';
import { consumeInvite } from './invites.js';
import type { LoginLockout } from './lockout.js';
import {
  bootstrapUser,
  findBrowserSessions,
  findLoginByEmail,
  findUserById,
  findRefreshTokenForUpdate,
  getDefaultWorkspaceId,
  lockVerifiedCredential,
  markRefreshTokenUsed,
  revokeRefreshFamily,
  revokeUserRefreshTokens,
  setEmailVerified,
  setSignupInviteUser,
  updatePasswordHash,
  type BrowserSessionRow,
  type UserRow,
} from './repository.js';
import type {
  AuthSessionBody,
  BrowserAccountsBody,
  LoginInput,
  LogoutInput,
  RefreshSessionBody,
  RegisterInput,
  UserBody,
} from './schemas.js';
import type { Config } from '../../config.js';
import { invitationAllowsSignup } from './workspace-invitations.js';
import {
  createSession,
  hashRefreshToken,
  LEGACY_REFRESH_COOKIE,
  MAX_BROWSER_ACCOUNTS,
  refreshCookieName,
  type BrowserToken,
  type Session,
  type SessionDeps,
} from './session.js';

export interface AuthServiceDeps extends SessionDeps {
  config: SessionDeps['config'] & { accessTokenTtlSeconds: number };
}

/** Perfil no formato da API, sem o que mais a linha tiver (o hash da senha, no login). */
export const toUserBody = (row: UserRow): UserBody => ({
  id: row.id,
  email: row.email,
  display_name: row.display_name,
  locale: row.locale,
  timezone: row.timezone,
  email_verified_at: row.email_verified_at ? row.email_verified_at.toISOString() : null,
  is_demo: row.is_demo,
});

/** As sessões dos tokens que o navegador mandou, cada uma com o cookie dela. */
async function browserSessions(
  tx: Tx,
  tokens: readonly BrowserToken[],
): Promise<(BrowserSessionRow & BrowserToken)[]> {
  const sent = tokens.map((t) => ({ ...t, hash: hashRefreshToken(t.token) }));
  const rows = await findBrowserSessions(
    tx,
    sent.map((t) => t.hash),
    REFRESH_REUSE_GRACE_SECONDS,
  );
  return rows.flatMap((row) =>
    sent
      .filter((t) => t.hash.equals(row.token_hash))
      .map(({ cookie, token }) => ({ ...row, cookie, token })),
  );
}

/**
 * `409 TOO_MANY_ACCOUNTS` se este navegador já tem `MAX_BROWSER_ACCOUNTS` contas logadas (BE-212). Entrar
 * de novo com uma delas (`userId`) pode. Chame antes de gravar: quem lança desfaz a transação.
 */
async function assertRoomForAccount(
  tx: Tx,
  tokens: readonly BrowserToken[],
  userId?: string,
): Promise<void> {
  const others = (await browserSessions(tx, tokens)).filter(
    (s) => s.usable && s.user_id !== userId,
  );
  if (new Set(others.map((s) => s.user_id)).size >= MAX_BROWSER_ACCOUNTS) {
    throw new ApiError(409, 'TOO_MANY_ACCOUNTS');
  }
}

/**
 * Cadastro (BE-011). O hash da senha é feito antes da transação (é lento e não precisa de
 * conexão). Depois, numa transação só: `bootstrap_user()`, refresh token e leitura do perfil.
 * Se qualquer passo falhar, nada fica gravado (nem o usuário).
 *
 * No modo `invite` (BE-145), o convite é usado nessa mesma transação, antes de criar o usuário: se o
 * cadastro falhar, ele continua valendo. A resposta não diz por que um convite foi recusado.
 *
 * O link de confirmação do e-mail (BE-148) vai para a fila na mesma transação. Convite preso ao e-mail já
 * confirma, sem link.
 */
export async function register(
  deps: AuthServiceDeps & { config: Pick<Config, 'registrationMode' | 'appUrl'> },
  input: RegisterInput,
  userAgent: string | undefined,
  browser: readonly BrowserToken[],
): Promise<{ body: AuthSessionBody; session: Session }> {
  const { registrationMode, appUrl } = deps.config;
  const notAllowed = () => new ApiError(403, 'REGISTRATION_NOT_ALLOWED');
  if (registrationMode === 'closed') throw notAllowed();
  const inviteCode = registrationMode === 'invite' ? input.invite_code : undefined;
  if (registrationMode === 'invite' && !inviteCode) throw notAllowed();

  const passwordHash = await hashPassword(input.password);

  return withAnonTx(async (tx) => {
    await assertRoomForAccount(tx, browser);
    const invite = inviteCode ? await consumeInvite(tx, inviteCode, input.email) : undefined;
    // Um convite para um espaço (BE-182) é sempre preso ao e-mail, e continua valendo para ser aceito.
    const invited =
      !invite && !!inviteCode && (await invitationAllowsSignup(tx, inviteCode, input.email));
    if (inviteCode && !invite && !invited) throw notAllowed();

    const { user_id, workspace_id } = await bootstrapUser(
      tx,
      input.email,
      input.display_name,
      passwordHash,
    );
    if (invite) await setSignupInviteUser(tx, invite.id, user_id);
    if (invited || invite?.email_bound) await setEmailVerified(tx, user_id);
    else await sendVerificationEmail(tx, appUrl, { id: user_id, email: input.email });
    const session = await createSession(tx, deps, user_id, { userAgent });
    const user = await findUserById(tx, user_id);
    if (!user) throw new Error(`Usuário ${user_id} sumiu durante o cadastro.`);

    return {
      session,
      body: {
        access_token: session.accessToken,
        token_type: 'Bearer' as const,
        expires_in: deps.config.accessTokenTtlSeconds,
        user: toUserBody(user),
        default_workspace_id: workspace_id,
      },
    };
  });
}

/** Abre a sessão e monta a resposta. Usado no login com senha (BE-012) e com chave de acesso (BE-203). */
export async function openSession(
  tx: Tx,
  deps: AuthServiceDeps,
  user: UserRow,
  userAgent: string | undefined,
  browser: readonly BrowserToken[],
): Promise<{ body: AuthSessionBody; session: Session }> {
  await assertRoomForAccount(tx, browser, user.id);
  const session = await createSession(tx, deps, user.id, { userAgent });
  return {
    session,
    body: {
      access_token: session.accessToken,
      token_type: 'Bearer' as const,
      expires_in: deps.config.accessTokenTtlSeconds,
      user: toUserBody(user),
      default_workspace_id: await getDefaultWorkspaceId(tx, user.id),
    },
  };
}

export interface LoginDeps extends AuthServiceDeps {
  lockout: Pick<LoginLockout, 'assertNotLocked' | 'registerFailure' | 'registerSuccess'>;
}

/**
 * Login (BE-012), com o e-mail já normalizado pelo schema.
 *
 * - E-mail bloqueado por falhas seguidas (BE-010) → `429` antes de tocar no banco.
 * - E-mail inexistente (ou usuário excluído) verifica a senha contra um hash falso: mesmo tempo
 *   e mesma resposta (`401 INVALID_CREDENTIALS`) de uma senha errada. As duas contam como falha.
 * - Três passos (BE-132): lê o usuário numa transação curta, confere a senha **sem conexão** (o
 *   Argon2 é lento e prenderia o pool) e abre a sessão em outra transação, que confere se o usuário
 *   e o hash continuam os mesmos. Se mudaram no meio → `401 INVALID_CREDENTIALS`.
 * - O bloqueio é conferido de novo depois da senha: tentativas simultâneas passam juntas pela
 *   primeira checagem, antes de qualquer falha ser contada.
 * - Hash com parâmetros antigos é refeito com os atuais, também fora da transação.
 * - Cada login abre uma família nova de refresh token: entrar em outro navegador não derruba
 *   a sessão deste.
 */
export async function login(
  deps: LoginDeps,
  input: LoginInput,
  userAgent: string | undefined,
  browser: readonly BrowserToken[],
): Promise<{ body: AuthSessionBody; session: Session }> {
  deps.lockout.assertNotLocked(input.email);

  const row = await withAnonTx((tx) => findLoginByEmail(tx, input.email));

  const ok = await verifyPassword(
    row?.password_hash ?? (await dummyPasswordHash()),
    input.password,
  );
  deps.lockout.assertNotLocked(input.email);
  if (!row || !ok) {
    deps.lockout.registerFailure(input.email);
    throw new ApiError(401, 'INVALID_CREDENTIALS');
  }
  deps.lockout.registerSuccess(input.email);
  const newHash = needsRehash(row.password_hash) ? await hashPassword(input.password) : undefined;

  return withAnonTx(async (tx) => {
    if (!(await lockVerifiedCredential(tx, row.id, row.password_hash))) {
      throw new ApiError(401, 'INVALID_CREDENTIALS');
    }
    if (newHash) await updatePasswordHash(tx, row.id, row.password_hash, newHash);

    return openSession(tx, deps, row, userAgent, browser);
  });
}

/**
 * Tolerância de reuso do refresh (BE-013): um refresh já usado que volta em até 10 s (duas abas
 * renovando ao mesmo tempo) recebe um token "irmão" em vez de derrubar a sessão.
 */
export const REFRESH_REUSE_GRACE_SECONDS = 10;

export type RefreshResult =
  | { kind: 'ok'; body: RefreshSessionBody; session: Session; clear: string[] }
  /** Cookie ausente, desconhecido, vencido, revogado, de usuário excluído ou reusado. */
  | { kind: 'invalid'; clear: string[] };

/**
 * Refresh (BE-013): troca o refresh token do cookie por um access token e um refresh novos.
 *
 * Com `userId`, a sessão dessa conta neste navegador; sem ele, a do login mais recente (BE-212). `clear`
 * são os cookies que deixaram de servir: os das outras contas nunca entram.
 *
 * - Não existe, vencido, revogado ou de usuário excluído → `invalid`.
 * - Já usado há mais de 10 s (reuso: sinal de roubo) → revoga **toda a família** e `invalid`.
 *   A revogação é gravada: o serviço devolve o resultado e a transação faz COMMIT; quem chama
 *   responde o `401` depois.
 * - Já usado há até 10 s → emite um irmão (mesma família e vencimento), sem mexer no `used_at`.
 * - Senão marca `used_at` e emite o próximo da mesma família, com o mesmo `expires_at`: a sessão
 *   termina 30 dias depois do login, por mais que renove.
 */
export async function refresh(
  deps: AuthServiceDeps,
  browser: readonly BrowserToken[],
  userAgent: string | undefined,
  userId?: string,
): Promise<RefreshResult> {
  return withAnonTx(async (tx): Promise<RefreshResult> => {
    const sessions = await browserSessions(tx, browser);
    const invalid = (): RefreshResult => ({
      kind: 'invalid',
      clear: cookiesToClear(browser, sessions, userId),
    });
    const chosen = sessions.find((s) => userId === undefined || s.user_id === userId);
    if (!chosen) return invalid();

    const t = await findRefreshTokenForUpdate(tx, chosen.token_hash, REFRESH_REUSE_GRACE_SECONDS);
    if (!t || t.expired || t.revoked || !t.user_active) return invalid();

    if (t.used && !t.used_within_grace) {
      await revokeRefreshFamily(tx, t.family_id);
      return invalid();
    }
    if (!t.used) await markRefreshTokenUsed(tx, t.id);

    const session = await createSession(tx, deps, t.user_id, {
      userAgent,
      familyId: t.family_id,
      expiresAt: t.expires_at,
    });
    return {
      kind: 'ok',
      session,
      // O cookie antigo desta conta dá lugar ao que tem o nome dela.
      clear: sessions
        .filter((s) => s.cookie === LEGACY_REFRESH_COOKIE && s.user_id === t.user_id)
        .map((s) => s.cookie),
      body: {
        access_token: session.accessToken,
        token_type: 'Bearer' as const,
        expires_in: deps.config.accessTokenTtlSeconds,
      },
    };
  });
}

/**
 * Os cookies que não servem mais depois de uma recusa ou de uma saída: os da conta pedida ou, sem ela,
 * todos os que não são de outra sessão que ainda vale. O antigo sai também quando não é de ninguém.
 */
function cookiesToClear(
  browser: readonly BrowserToken[],
  sessions: readonly (BrowserSessionRow & BrowserToken)[],
  userId: string | undefined,
  ended: ReadonlySet<string> = new Set(),
): string[] {
  const ownerOf = new Map(sessions.map((s) => [s.cookie, s]));
  const names = new Set([...browser.map((t) => t.cookie), LEGACY_REFRESH_COOKIE]);
  const dead = [...names].filter((name) => {
    const session = ownerOf.get(name);
    if (!session) return userId === undefined || name === LEGACY_REFRESH_COOKIE;
    if (userId !== undefined) return session.user_id === userId;
    return ended.has(session.family_id) || !session.usable;
  });
  return userId === undefined ? dead : [...new Set([refreshCookieName(userId), ...dead])];
}

/** As contas com sessão neste navegador (BE-212), por nome. Não renova nem muda nada. */
export const listAccounts = (browser: readonly BrowserToken[]): Promise<BrowserAccountsBody> =>
  withAnonTx(async (tx) => {
    const accounts = new Map(
      (await browserSessions(tx, browser))
        .filter((s) => s.usable)
        .map(({ user_id: id, display_name, email, is_demo }) => [
          id,
          { id, display_name, email, is_demo },
        ]),
    );
    return {
      data: [...accounts.values()].sort(
        (a, b) =>
          a.display_name.localeCompare(b.display_name, 'pt-BR') || a.email.localeCompare(b.email),
      ),
    };
  });

/**
 * Logout (BE-014): revoga a família do refresh token da conta `user_id` ou, sem ela, do login mais recente
 * neste navegador. `all_accounts` revoga a de todas as contas daqui (BE-212), e `all_sessions`, todos os
 * refresh tokens da conta, em todos os aparelhos. Nunca falha: sem cookie, ou com cookie desconhecido,
 * vencido ou já revogado, não faz nada (revogar um token já inválido é inofensivo). Sem cookie
 * que identifique o usuário, `all_sessions` também não revoga nada.
 *
 * Na conta de demonstração, `all_sessions` vale como a saída comum: as outras sessões são de outros
 * visitantes (BE-193).
 *
 * Devolve os cookies a apagar.
 */
export async function logout(
  browser: readonly BrowserToken[],
  { all_sessions, all_accounts, user_id }: NonNullable<LogoutInput> = {},
): Promise<string[]> {
  return withAnonTx(async (tx) => {
    const sessions = await browserSessions(tx, browser);
    const leaving = all_accounts
      ? sessions
      : user_id === undefined
        ? sessions.slice(0, 1)
        : sessions.filter((s) => s.user_id === user_id);
    for (const s of leaving) {
      if (all_sessions && !s.is_demo) await revokeUserRefreshTokens(tx, s.user_id);
      else await revokeRefreshFamily(tx, s.family_id);
    }
    return cookiesToClear(browser, sessions, user_id, new Set(leaving.map((s) => s.family_id)));
  });
}
