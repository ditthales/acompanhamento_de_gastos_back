// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { ECDH } from 'node:crypto';
import { z } from 'zod';
import { ENDPOINT_MAX, isPushEndpoint } from './endpoint.js';

const EXAMPLE_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/EXEMPLO-nao-e-um-aparelho';

const text = { error: (i: { input?: unknown }) => (i.input ? 'must be a string' : 'required') };

/** Ponto P-256 sem compressão, em base64url. Um inválido só falharia na hora de cifrar. */
const isPublicKey = (value: string): boolean => {
  if (!/^[A-Za-z0-9_-]{87}$/.test(value)) return false;
  try {
    ECDH.convertKey(value, 'prime256v1', 'base64url', 'hex', 'uncompressed');
    return true;
  } catch {
    return false;
  }
};

/** Resposta de `GET /v1/me/push`. */
export const PushStatus = z
  .object({
    enabled: z.boolean().describe('`false`: este servidor não envia notificações.'),
    public_key: z
      .string()
      .nullable()
      .describe('A `applicationServerKey` de `pushManager.subscribe()`. `null` se desligado.'),
  })
  .meta({ id: 'PushStatus', examples: [{ enabled: false, public_key: null }] });

export type PushStatusBody = z.output<typeof PushStatus>;

/** Corpo de `PUT /v1/me/push/subscription`: o que sai de `PushSubscription.toJSON()`. */
export const PushSubscriptionBody = z
  .strictObject({
    endpoint: z
      .string(text)
      .refine(isPushEndpoint, 'must be the https address of a known push service')
      .describe(`Endereço de envio do aparelho, com até ${ENDPOINT_MAX} caracteres.`),
    keys: z.strictObject({
      p256dh: z.string(text).refine(isPublicKey, 'must be a P-256 public key in base64url'),
      auth: z.string(text).regex(/^[A-Za-z0-9_-]{22}$/, 'must be 16 bytes in base64url'),
    }),
    expirationTime: z.number().nullish().describe('Vem no `toJSON()`. É ignorado.'),
  })
  .meta({
    examples: [
      {
        endpoint: EXAMPLE_ENDPOINT,
        keys: {
          p256dh:
            'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
          auth: 'BTBZMqHH6r4Tts7J_aSIgg',
        },
      },
    ],
  });

export type PushSubscriptionInput = z.output<typeof PushSubscriptionBody>;

/** Corpo de `DELETE /v1/me/push/subscription`. */
export const DeletePushSubscriptionBody = z
  .strictObject({
    endpoint: z.string(text).min(1).max(ENDPOINT_MAX, `must be at most ${ENDPOINT_MAX} characters`),
  })
  .meta({ examples: [{ endpoint: EXAMPLE_ENDPOINT }] });

const bool = z.boolean({ error: () => 'must be a boolean' });
const integer = (min: number, max: number) => {
  const message = `must be an integer between ${min} and ${max}`;
  return z
    .number({ error: () => message })
    .int(message)
    .min(min, message)
    .max(max, message);
};

const fields = {
  due_reminders: bool.describe('Lembretes de vencimento. Só chegam a quem ligou algum aparelho.'),
  hour: integer(6, 21).describe('Hora do aviso, no fuso da pessoa.'),
  days_before: integer(0, 3).describe('Também avisa tantos dias antes. `0`: só no dia.'),
  include_income: bool.describe('Inclui o que há para receber.'),
  show_details: bool.describe(
    'Com `false`, o aviso não traz nomes nem valores: ele aparece com a tela bloqueada.',
  ),
};

/** O que vale para quem nunca mudou nada. Igual aos padrões da migração `046`. */
export const DEFAULT_PREFERENCES = {
  due_reminders: true,
  hour: 9,
  days_before: 1,
  include_income: true,
  show_details: false,
};

/** Preferências de notificação da pessoa. Valem em todos os aparelhos dela. */
export const NotificationPreferences = z
  .object(fields)
  .meta({ id: 'NotificationPreferences', examples: [DEFAULT_PREFERENCES] });

export type NotificationPreferencesBody = z.output<typeof NotificationPreferences>;

export const UpdatePreferencesBody = z
  .strictObject(fields)
  .partial()
  .meta({ examples: [{ hour: 8, days_before: 2 }] });

export type UpdatePreferencesInput = z.output<typeof UpdatePreferencesBody>;
