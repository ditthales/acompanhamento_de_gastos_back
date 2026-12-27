// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Config } from '../../config.js';
import type { Tx } from '../../db/tx.js';
import { ApiError } from '../../lib/errors.js';
import { lockActiveSession } from '../auth/repository.js';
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

export const getPreferences = async (
  tx: Tx,
  userId: string,
): Promise<NotificationPreferencesBody> =>
  (await findPreferences(tx, userId)) ?? DEFAULT_PREFERENCES;
