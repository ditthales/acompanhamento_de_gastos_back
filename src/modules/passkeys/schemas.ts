import { z } from 'zod';
import { uuid } from '../../lib/schemas.js';

const str = () => z.string('must be a string');
/** Conteúdo binário em base64url, com folga sobre o que os aparelhos mandam. */
const binary = (max = 8192) =>
  str()
    .min(1, 'must not be empty')
    .max(max, `must be at most ${max} characters`)
    .regex(/^[\w-]+$/, 'must be base64url');

const Name = str()
  .trim()
  .min(1, 'must be at least 1 character')
  .max(60, 'must be at most 60 characters')
  .describe('Como a pessoa reconhece a chave.')
  .meta({ example: 'iPhone' });

const NAME_EXAMPLE = 'iPhone';
const CREDENTIAL_ID = 'q9Yx0b1mT2uW3vX4yZ5a6A';

/** Uma chave de acesso, sem nada do que o aparelho mandou. */
export const Passkey = z
  .object({
    id: uuid,
    name: z.string(),
    created_at: z.iso.datetime({ offset: true }),
    last_used_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Última entrada com ela. `null` se nunca foi usada.'),
  })
  .meta({
    id: 'Passkey',
    description: 'Chave de acesso: entrar com Face ID, Touch ID ou a digital.',
    examples: [
      {
        id: '3f0c1d2e-5b6a-4c7d-8e9f-0a1b2c3d4e5f',
        name: NAME_EXAMPLE,
        created_at: '2026-12-27T12:00:00.000Z',
        last_used_at: null,
      },
    ],
  });
export type PasskeyBody = z.output<typeof Passkey>;

export const PasskeyList = z.object({
  data: z.array(Passkey).describe('Da mais nova para a mais antiga.'),
});

export const PasskeyParams = z.object({ id: uuid });

export const RenamePasskeyBody = z
  .strictObject({ name: Name })
  .meta({ examples: [{ name: 'iPhone da Ana' }] });

export const PasskeyOptionsBody = z
  .strictObject({
    password: str()
      .min(1, 'must be at least 1 character')
      .max(128, 'must be at most 128 characters')
      .describe('A senha atual.'),
  })
  .meta({ examples: [{ password: 'uma-senha-longa' }] });

const Descriptor = z.object({
  id: z.string(),
  type: z.literal('public-key'),
  transports: z.array(z.string()).optional(),
});

/** Opções de `navigator.credentials.create()`, em JSON (WebAuthn). */
export const PasskeyCreationOptions = z
  .object({
    challenge: z.string(),
    rp: z.object({ id: z.string(), name: z.string() }),
    user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
    pubKeyCredParams: z.array(z.object({ type: z.literal('public-key'), alg: z.number().int() })),
    timeout: z.number().int().describe('Validade do desafio, em milissegundos.'),
    excludeCredentials: z.array(Descriptor),
    authenticatorSelection: z.object({
      residentKey: z.literal('required'),
      requireResidentKey: z.boolean().optional(),
      userVerification: z.literal('required'),
    }),
    attestation: z.literal('none'),
    extensions: z.object({ credProps: z.boolean().optional() }).optional(),
  })
  .meta({
    id: 'PasskeyCreationOptions',
    description: 'Vai como está para `startRegistration` do `@simplewebauthn/browser`.',
  });
export type CreationOptionsBody = z.output<typeof PasskeyCreationOptions>;

/** Opções de `navigator.credentials.get()`, em JSON (WebAuthn). */
export const PasskeyRequestOptions = z
  .object({
    challenge: z.string(),
    rpId: z.string(),
    timeout: z.number().int().describe('Validade do desafio, em milissegundos.'),
    userVerification: z.literal('required'),
  })
  .meta({
    id: 'PasskeyRequestOptions',
    description: 'Vai como está para `startAuthentication` do `@simplewebauthn/browser`.',
  });
export type RequestOptionsBody = z.output<typeof PasskeyRequestOptions>;

// Os navegadores acrescentam campos com o tempo: os que não usamos são ignorados, e não recusados.
const credentialBase = {
  id: binary(1400),
  rawId: binary(1400),
  type: z.literal('public-key'),
  authenticatorAttachment: z.string().max(32).nullish(),
};

/** Corpo de `POST /v1/me/passkeys`. */
export const CreatePasskeyBody = z
  .strictObject({
    name: Name,
    credential: z
      .object({
        ...credentialBase,
        response: z.object({
          clientDataJSON: binary(),
          attestationObject: binary(),
          transports: z.array(str().max(32)).max(10).optional(),
        }),
      })
      .describe('O que `startRegistration` devolveu.'),
  })
  .meta({
    examples: [
      {
        name: NAME_EXAMPLE,
        credential: {
          id: CREDENTIAL_ID,
          rawId: CREDENTIAL_ID,
          type: 'public-key',
          response: {
            clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0',
            attestationObject: 'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YQ',
            transports: ['internal', 'hybrid'],
          },
        },
      },
    ],
  });
export type CreatePasskeyInput = z.output<typeof CreatePasskeyBody>;

/** Corpo de `POST /v1/auth/passkey/login`. */
export const PasskeyLoginBody = z
  .strictObject({
    credential: z
      .object({
        ...credentialBase,
        response: z.object({
          clientDataJSON: binary(),
          authenticatorData: binary(),
          signature: binary(),
          userHandle: binary(200).describe('Vem sempre nas chaves criadas aqui.'),
        }),
      })
      .describe('O que `startAuthentication` devolveu.'),
  })
  .meta({
    examples: [
      {
        credential: {
          id: CREDENTIAL_ID,
          rawId: CREDENTIAL_ID,
          type: 'public-key',
          response: {
            clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0',
            authenticatorData: 'SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MFAAAAAQ',
            signature: 'MEUCIQDx',
            userHandle: 'OWIyZjZjMWUtM2E0ZC00ZTVmLThhNmItN2M4ZDllMGYxYTJi',
          },
        },
      },
    ],
  });
export type PasskeyLoginInput = z.output<typeof PasskeyLoginBody>;
