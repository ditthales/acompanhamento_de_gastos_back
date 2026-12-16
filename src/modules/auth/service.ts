// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { withAnonTx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import {
  dummyPasswordHash,
  hashPassword,
  needsRehash,
  verifyPassword,
} from '../../lib/password.js';
import type { LoginLockout } from './lockout.js';
import {
  bootstrapUser,
  findLoginByEmail,
  findUserById,
  getDefaultWorkspaceId,
  updatePasswordHash,
} from './repository.js';
import type { AuthSessionBody, LoginInput, RegisterInput } from './schemas.js';
import { createSession, type Session, type SessionDeps } from './session.js';

export interface AuthServiceDeps extends SessionDeps {
  config: SessionDeps['config'] & { accessTokenTtlSeconds: number };
}

/**
 * Cadastro (BE-011). O hash da senha é feito antes da transação (é lento e não precisa de
 * conexão). Depois, numa transação só: `bootstrap_user()`, refresh token e leitura do perfil.
 * Se qualquer passo falhar, nada fica gravado (nem o usuário).
 */
export async function register(
  deps: AuthServiceDeps,
  input: RegisterInput,
  userAgent: string | undefined,
): Promise<{ body: AuthSessionBody; session: Session }> {
  const passwordHash = await hashPassword(input.password);

  return withAnonTx(async (tx) => {
    const { user_id, workspace_id } = await bootstrapUser(
      tx,
      input.email,
      input.display_name,
      passwordHash,
    );
    const session = await createSession(tx, deps, user_id, { userAgent });
    const user = await findUserById(tx, user_id);
    if (!user) throw new Error(`Usuário ${user_id} sumiu durante o cadastro.`);

    return {
      session,
      body: {
        access_token: session.accessToken,
        token_type: 'Bearer' as const,
        expires_in: deps.config.accessTokenTtlSeconds,
        user,
        default_workspace_id: workspace_id,
      },
    };
  });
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
 * - Hash com parâmetros antigos é refeito com os atuais.
 * - Cada login abre uma família nova de refresh token: entrar em outro navegador não derruba
 *   a sessão deste.
 */
export async function login(
  deps: LoginDeps,
  input: LoginInput,
  userAgent: string | undefined,
): Promise<{ body: AuthSessionBody; session: Session }> {
  deps.lockout.assertNotLocked(input.email);

  return withAnonTx(async (tx) => {
    const row = await findLoginByEmail(tx, input.email);
    const ok = await verifyPassword(
      row?.password_hash ?? (await dummyPasswordHash()),
      input.password,
    );
    if (!row || !ok) {
      deps.lockout.registerFailure(input.email);
      throw new ApiError(401, 'INVALID_CREDENTIALS');
    }
    deps.lockout.registerSuccess(input.email);

    if (needsRehash(row.password_hash)) {
      await updatePasswordHash(tx, row.id, await hashPassword(input.password));
    }

    const session = await createSession(tx, deps, row.id, { userAgent });
    const { id, email, display_name, locale, timezone } = row;

    return {
      session,
      body: {
        access_token: session.accessToken,
        token_type: 'Bearer' as const,
        expires_in: deps.config.accessTokenTtlSeconds,
        user: { id, email, display_name, locale, timezone },
        default_workspace_id: await getDefaultWorkspaceId(tx, row.id),
      },
    };
  });
}
