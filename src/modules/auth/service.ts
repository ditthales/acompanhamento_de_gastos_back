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
  findLoginByEmail,
  findUserById,
  findRefreshTokenForUpdate,
  findRefreshTokenOwner,
  getDefaultWorkspaceId,
  lockVerifiedCredential,
  markRefreshTokenUsed,
  revokeRefreshFamily,
  revokeUserRefreshTokens,
  setEmailVerified,
  setSignupInviteUser,
  updatePasswordHash,
  type UserRow,
} from './repository.js';
import type {
  AuthSessionBody,
  LoginInput,
  RefreshSessionBody,
  RegisterInput,
  UserBody,
} from './schemas.js';
import type { Config } from '../../config.js';
import { invitationAllowsSignup } from './workspace-invitations.js';
import { createSession, hashRefreshToken, type Session, type SessionDeps } from './session.js';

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
): Promise<{ body: AuthSessionBody; session: Session }> {
  const { registrationMode, appUrl } = deps.config;
  const notAllowed = () => new ApiError(403, 'REGISTRATION_NOT_ALLOWED');
  if (registrationMode === 'closed') throw notAllowed();
  const inviteCode = registrationMode === 'invite' ? input.invite_code : undefined;
  if (registrationMode === 'invite' && !inviteCode) throw notAllowed();

  const passwordHash = await hashPassword(input.password);

  return withAnonTx(async (tx) => {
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
): Promise<{ body: AuthSessionBody; session: Session }> {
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

    return openSession(tx, deps, row, userAgent);
  });
}

/**
 * Tolerância de reuso do refresh (BE-013): um refresh já usado que volta em até 10 s (duas abas
 * renovando ao mesmo tempo) recebe um token "irmão" em vez de derrubar a sessão.
 */
export const REFRESH_REUSE_GRACE_SECONDS = 10;

export type RefreshResult =
  | { kind: 'ok'; body: RefreshSessionBody; session: Session }
  /** Cookie ausente, desconhecido, vencido, revogado, de usuário excluído ou reusado. */
  | { kind: 'invalid' };

/**
 * Refresh (BE-013): troca o refresh token do cookie por um access token e um refresh novos.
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
  token: string | undefined,
  userAgent: string | undefined,
): Promise<RefreshResult> {
  if (!token) return { kind: 'invalid' };

  return withAnonTx(async (tx): Promise<RefreshResult> => {
    const t = await findRefreshTokenForUpdate(
      tx,
      hashRefreshToken(token),
      REFRESH_REUSE_GRACE_SECONDS,
    );
    if (!t || t.expired || t.revoked || !t.user_active) return { kind: 'invalid' };

    if (t.used && !t.used_within_grace) {
      await revokeRefreshFamily(tx, t.family_id);
      return { kind: 'invalid' };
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
      body: {
        access_token: session.accessToken,
        token_type: 'Bearer' as const,
        expires_in: deps.config.accessTokenTtlSeconds,
      },
    };
  });
}

/**
 * Logout (BE-014): revoga a família do refresh token do cookie ou, com `allSessions`, todos os
 * refresh tokens do usuário dono dele. Nunca falha: sem cookie, ou com cookie desconhecido,
 * vencido ou já revogado, não faz nada (revogar um token já inválido é inofensivo). Sem cookie
 * que identifique o usuário, `allSessions` também não revoga nada.
 *
 * Na conta de demonstração, `allSessions` vale como a saída comum: as outras sessões são de outros
 * visitantes (BE-193).
 */
export async function logout(token: string | undefined, allSessions: boolean): Promise<void> {
  if (!token) return;

  await withAnonTx(async (tx) => {
    const t = await findRefreshTokenOwner(tx, hashRefreshToken(token));
    if (!t) return;
    if (allSessions && !t.is_demo) await revokeUserRefreshTokens(tx, t.user_id);
    else await revokeRefreshFamily(tx, t.family_id);
  });
}
