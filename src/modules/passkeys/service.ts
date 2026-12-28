// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import { createHash } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { decodeAttestationObject, decodeClientDataJSON } from '@simplewebauthn/server/helpers';
import type { Config } from '../../config.js';
import { withAnonTx, withUserTx, type Tx } from '../../db/tx.js';
import { ApiError, businessRule, notFound } from '../../lib/errors.js';
import { checkCurrentPassword, type PasswordLockout } from '../auth/current-password.js';
import { findUserById, lockActiveUserCredential } from '../auth/repository.js';
import type { AuthSessionBody } from '../auth/schemas.js';
import { openSession, type AuthServiceDeps } from '../auth/service.js';
import type { BrowserToken, Session } from '../auth/session.js';
import { enqueueEmail } from '../email/outbox.js';
import * as repo from './repository.js';
import type {
  CreatePasskeyInput,
  CreationOptionsBody,
  PasskeyBody,
  PasskeyLoginInput,
  RequestOptionsBody,
} from './schemas.js';

/** Chaves por pessoa. */
export const MAX_PASSKEYS = 10;
/** Validade de cada desafio. */
export const CHALLENGE_TTL_SECONDS = 5 * 60;
/** EdDSA, ES256 e RS256: o que os aparelhos usam. */
const ALGORITHMS = [-8, -7, -257];

type RpConfig = Pick<Config, 'webauthnRpId' | 'appUrl'>;

const sha256 = (value: string) => createHash('sha256').update(value).digest();
const toBody = (row: repo.PasskeyRow): PasskeyBody => ({
  id: row.id,
  name: row.name,
  created_at: row.created_at.toISOString(),
  last_used_at: row.last_used_at?.toISOString() ?? null,
});

/** O desafio que o aparelho assinou. `undefined` se o conteúdo não é o esperado. */
function challengeOf(clientDataJSON: string): string | undefined {
  try {
    const { challenge } = decodeClientDataJSON(clientDataJSON) as { challenge?: unknown };
    return typeof challenge === 'string' ? challenge : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Só aceita o que os navegadores mandam com `attestation: 'none'`: sem certificado do fabricante. A
 * biblioteca seguiria os endereços escritos num certificado, e quem o manda não pode fazer a API ir aonde
 * quiser.
 */
function hasCertificate(attestationObject: string): boolean {
  const decoded = decodeAttestationObject(Buffer.from(attestationObject, 'base64url'));
  const format = decoded.get('fmt');
  return !(
    format === 'none' ||
    (format === 'packed' && decoded.get('attStmt').get('x5c') === undefined)
  );
}

/** `POST /v1/me/passkeys/options` (BE-203): pede a senha e devolve as opções de criação. */
export async function creationOptions(
  config: RpConfig,
  lockout: PasswordLockout,
  userId: string,
  password: string,
): Promise<CreationOptionsBody> {
  const { user } = await checkCurrentPassword(lockout, userId, password);
  return withUserTx(userId, async (tx) => {
    const existing = await repo.listCredentials(tx, userId);
    if (existing.length >= MAX_PASSKEYS) throw businessRule('too_many_passkeys');
    const options = await generateRegistrationOptions({
      rpName: 'Tudo Acertado',
      rpID: config.webauthnRpId,
      // O UUID, e nunca o e-mail: ele fica no aparelho e volta na entrada.
      userID: new TextEncoder().encode(user.id),
      userName: user.email,
      userDisplayName: user.display_name,
      timeout: CHALLENGE_TTL_SECONDS * 1000,
      attestationType: 'none',
      excludeCredentials: existing.map((c) => ({
        id: c.credential_id.toString('base64url'),
        transports: c.transports,
      })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      supportedAlgorithmIDs: ALGORITHMS,
    });
    await repo.insertChallenge(tx, {
      hash: sha256(options.challenge),
      userId,
      ttlSeconds: CHALLENGE_TTL_SECONDS,
    });
    return options as CreationOptionsBody;
  });
}

/**
 * `POST /v1/me/passkeys` (BE-203). O desafio, preso à pessoa, prova que ela deu a senha há até 5 minutos.
 * Ele é usado numa transação própria: uma resposta recusada também o gasta.
 */
export async function createPasskey(
  config: RpConfig,
  userId: string,
  { name, credential }: CreatePasskeyInput,
): Promise<PasskeyBody> {
  const invalid = () => new ApiError(400, 'INVALID_PASSKEY');
  const challenge = challengeOf(credential.response.clientDataJSON);
  if (challenge === undefined) throw invalid();
  if (!(await withUserTx(userId, (tx) => repo.consumeChallenge(tx, sha256(challenge), userId)))) {
    throw invalid();
  }

  let info;
  try {
    if (hasCertificate(credential.response.attestationObject)) throw invalid();
    ({ registrationInfo: info } = await verifyRegistrationResponse({
      response: credential as Parameters<typeof verifyRegistrationResponse>[0]['response'],
      expectedChallenge: challenge,
      expectedOrigin: new URL(config.appUrl).origin,
      expectedRPID: config.webauthnRpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    }));
  } catch {
    throw invalid(); // a biblioteca lança um erro para cada conferência que falha
  }
  if (!info) throw invalid();
  const { id, publicKey, counter } = info.credential;

  return withUserTx(userId, async (tx) => {
    // A trava enfileira criações simultâneas: sem ela, passariam juntas pelo limite.
    if (!(await lockActiveUserCredential(tx, userId))) throw new ApiError(401, 'UNAUTHENTICATED');
    if ((await repo.listCredentials(tx, userId)).length >= MAX_PASSKEYS) {
      throw businessRule('too_many_passkeys');
    }
    const row = await repo.insertPasskey(tx, {
      userId,
      credentialId: Buffer.from(id, 'base64url'),
      publicKey: Buffer.from(publicKey),
      signCount: counter,
      transports: credential.response.transports ?? [],
      name,
    });
    if (!row) throw new ApiError(409, 'CONFLICT');
    const user = (await findUserById(tx, userId))!;
    await enqueueEmail(tx, user.email, 'chave_criada', {
      name,
      link: `${config.appUrl}/configuracoes`,
    });
    return toBody(row);
  });
}

export const listPasskeys = async (tx: Tx, userId: string) => ({
  data: (await repo.listPasskeys(tx, userId)).map(toBody),
});

export async function renamePasskey(
  tx: Tx,
  userId: string,
  id: string,
  name: string,
): Promise<PasskeyBody> {
  const row = await repo.renamePasskey(tx, userId, id, name);
  if (!row) throw notFound();
  return toBody(row);
}

export async function deletePasskey(tx: Tx, userId: string, id: string): Promise<void> {
  if (!(await repo.deletePasskey(tx, userId, id))) throw notFound();
}

/** `POST /v1/auth/passkey/options` (BE-203). Não pergunta quem é: a resposta é igual para todos. */
export async function loginOptions(config: RpConfig): Promise<RequestOptionsBody> {
  const options = await generateAuthenticationOptions({
    rpID: config.webauthnRpId,
    userVerification: 'required',
    timeout: CHALLENGE_TTL_SECONDS * 1000,
  });
  await withAnonTx((tx) =>
    repo.insertChallenge(tx, {
      hash: sha256(options.challenge),
      userId: null,
      ttlSeconds: CHALLENGE_TTL_SECONDS,
    }),
  );
  return options as RequestOptionsBody;
}

/**
 * `POST /v1/auth/passkey/login` (BE-203): a mesma sessão do login com senha. Toda falha dá o mesmo `401`,
 * sem dizer se a chave existe. Como no login, a conferência é feita sem conexão, e a transação que abre a
 * sessão confere de novo se a chave e a conta continuam valendo.
 */
export async function passkeyLogin(
  deps: AuthServiceDeps & { config: RpConfig },
  { credential }: PasskeyLoginInput,
  userAgent: string | undefined,
  browser: readonly BrowserToken[],
): Promise<{ body: AuthSessionBody; session: Session }> {
  const { config } = deps;
  const invalid = () => new ApiError(401, 'INVALID_PASSKEY');
  const challenge = challengeOf(credential.response.clientDataJSON);
  if (challenge === undefined) throw invalid();

  const stored = await withAnonTx(async (tx) =>
    (await repo.consumeChallenge(tx, sha256(challenge), null))
      ? repo.findCredential(tx, Buffer.from(credential.id, 'base64url'))
      : undefined,
  );
  if (!stored) throw invalid();
  // Quem o aparelho diz que é precisa ser o dono da chave.
  const userHandle = Buffer.from(credential.response.userHandle, 'base64url').toString();
  if (userHandle !== stored.user_id) throw invalid();

  let result;
  try {
    result = await verifyAuthenticationResponse({
      response: credential as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
      expectedChallenge: challenge,
      expectedOrigin: new URL(config.appUrl).origin,
      expectedRPID: config.webauthnRpId,
      credential: {
        id: credential.id,
        publicKey: new Uint8Array(stored.public_key),
        counter: stored.sign_count,
      },
      requireUserVerification: true,
    });
  } catch {
    throw invalid(); // inclusive o contador que voltou para trás
  }
  if (!result.verified) throw invalid();
  const { newCounter } = result.authenticationInfo;

  return withAnonTx(async (tx) => {
    if (!(await lockActiveUserCredential(tx, stored.user_id))) throw invalid();
    if (!(await repo.markPasskeyUsed(tx, stored.id, newCounter))) throw invalid();
    const user = await findUserById(tx, stored.user_id);
    if (!user) throw invalid();
    return openSession(tx, deps, user, userAgent, browser);
  });
}
