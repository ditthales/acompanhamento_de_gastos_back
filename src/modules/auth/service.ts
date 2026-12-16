// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { withAnonTx } from '../../db/tx.js';
import { hashPassword } from '../../lib/password.js';
import { bootstrapUser, findUserById } from './repository.js';
import type { AuthSessionBody, RegisterInput } from './schemas.js';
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
