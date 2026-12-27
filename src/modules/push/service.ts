// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Config } from '../../config.js';
import type { Tx } from '../../db/tx.js';
import { ApiError, notFound } from '../../lib/errors.js';
import { lockActiveSession } from '../auth/repository.js';
import { enqueuePush } from './outbox.js';
import { findPreferences, trimSubscriptions, upsertSubscription } from './repository.js';
import {
  DEFAULT_PREFERENCES,
  type NotificationPreferencesBody,
  type PushStatusBody,
  type PushSubscriptionInput,
} from './schemas.js';

/** Aparelhos por pessoa. O seguinte tira o usado há mais tempo. */
export const MAX_DEVICES = 10;

export const getPushStatus = ({ vapid }: Pick<Config, 'vapid'>): PushStatusBody => ({
  enabled: vapid !== undefined,
  public_key: vapid?.publicKey ?? null,
});

/**
 * `PUT /v1/me/push/subscription` (BE-200). O aparelho fica ligado à sessão que o mandou, para sair junto
 * com ela. O access token ainda vale alguns minutos depois de a pessoa sair, por isso a sessão é
 * conferida: senão o aparelho voltaria, sem ninguém para tirá-lo.
 */
export async function saveSubscription(
  tx: Tx,
  config: Pick<Config, 'vapid'>,
  user: { id: string; sessionId?: string },
  { endpoint, keys }: PushSubscriptionInput,
): Promise<void> {
  if (!config.vapid) throw new ApiError(409, 'PUSH_DISABLED');
  if (user.sessionId && !(await lockActiveSession(tx, user.sessionId))) {
    throw new ApiError(401, 'UNAUTHENTICATED');
  }
  await upsertSubscription(tx, {
    userId: user.id,
    sessionId: user.sessionId,
    endpoint,
    ...keys,
  });
  await trimSubscriptions(tx, user.id, MAX_DEVICES);
}

const TEST_TTL_MS = 10 * 60 * 1000;

/** `POST /v1/me/push/test` (BE-201): para a pessoa conferir que chega. */
export async function sendTest(
  tx: Tx,
  config: Pick<Config, 'vapid'>,
  userId: string,
  endpoint: string,
): Promise<void> {
  if (!config.vapid) throw new ApiError(409, 'PUSH_DISABLED');
  const queued = await enqueuePush(
    tx,
    userId,
    {
      title: 'Tudo Acertado',
      body: 'As notificações estão funcionando.',
      path: '/',
      topic: 'teste',
      expires_at: new Date(Date.now() + TEST_TTL_MS),
    },
    { endpoint },
  );
  if (queued === 0) throw notFound();
}

export const getPreferences = async (
  tx: Tx,
  userId: string,
): Promise<NotificationPreferencesBody> =>
  (await findPreferences(tx, userId)) ?? DEFAULT_PREFERENCES;
