// Schemas Zod de entrada e saída: fonte única para validação, tipos e OpenAPI.
import { z } from 'zod';

const str = (message = 'must be a string') =>
  z.string({ error: (issue) => (issue.input === undefined ? 'required' : message) });

/** E-mail: sem espaços nas pontas, em minúsculas, até 254 caracteres. */
export const Email = str()
  .trim()
  .toLowerCase()
  .max(254, 'must be at most 254 characters')
  .pipe(z.email('must be a valid email'))
  .meta({ example: 'ana@exemplo.com' });

/** Senha nova: 10 a 128 caracteres (cadastro e troca de senha, BE-016). */
export const NewPassword = str()
  .min(10, 'must be at least 10 characters')
  .max(128, 'must be at most 128 characters')
  .meta({ example: 'uma-senha-longa' });

/** Nome de exibição: 1 a 80 caracteres, sem espaços nas pontas. */
export const DisplayName = str()
  .min(1, 'must be at least 1 character')
  .max(80, 'must be at most 80 characters')
  .refine((s) => s === s.trim(), 'must not start or end with spaces')
  .meta({ example: 'Ana' });

/** Idiomas aceitos no MVP. */
export const LOCALES = ['pt-BR', 'en-US'] as const;

/**
 * Fuso horário: nome IANA válido (`America/Sao_Paulo`), devolvido na grafia canônica
 * (`america/sao_paulo` → `America/Sao_Paulo`). Recusa deslocamentos fixos (`+03:00`), que o
 * `Intl` aceita mas não são nomes IANA.
 */
export const TimeZone = str()
  .max(64, 'must be at most 64 characters')
  .transform((tz, ctx) => {
    let resolved: string | undefined;
    try {
      resolved = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
    } catch {
      resolved = undefined;
    }
    if (!resolved || /^[+-]/.test(resolved)) {
      ctx.addIssue({ code: 'custom', message: 'must be a valid IANA time zone' });
      return z.NEVER;
    }
    return resolved;
  })
  .meta({ example: 'America/Sao_Paulo' });

export const RegisterBody = z
  .strictObject({
    email: Email,
    password: NewPassword,
    display_name: DisplayName,
    invite_code: str()
      .trim()
      .max(200, 'must be at most 200 characters')
      .optional()
      .describe(
        'Código do convite, ou o token de um convite para um espaço. Obrigatório no modo `invite`; ' +
          'no `open`, é ignorado.',
      ),
  })
  .meta({
    examples: [
      {
        email: 'ana@exemplo.com',
        password: 'uma-senha-longa',
        display_name: 'Ana',
        invite_code: 'nT3v0m1Q2k8bW5yR7cXzL9pHs4fJ6gDaE0uVtYiOqMw',
      },
    ],
  });

/** Quem pode criar conta (BE-145). */
export const Registration = z
  .object({
    mode: z
      .enum(['open', 'invite', 'closed'])
      .describe('`open`: qualquer pessoa. `invite`: só com convite. `closed`: ninguém.'),
  })
  .meta({ id: 'Registration', examples: [{ mode: 'invite' }] });

export type RegisterInput = z.output<typeof RegisterBody>;

/**
 * Login (BE-012). Sem validar o formato do e-mail nem o tamanho mínimo da senha: um e-mail
 * malformado simplesmente não existe e uma senha curta simplesmente não confere (`401`).
 */
export const LoginBody = z
  .strictObject({
    email: str()
      .trim()
      .toLowerCase()
      .max(254, 'must be at most 254 characters')
      .meta({ example: 'ana@exemplo.com' }),
    password: str()
      .min(1, 'must be at least 1 character')
      .max(128, 'must be at most 128 characters')
      .meta({ example: 'uma-senha-longa' }),
  })
  .meta({ examples: [{ email: 'ana@exemplo.com', password: 'uma-senha-longa' }] });

export type LoginInput = z.output<typeof LoginBody>;

/** Pedido de recuperação de senha (BE-147). E-mail malformado simplesmente não existe, como no login. */
export const ForgotPasswordBody = z
  .strictObject({ email: LoginBody.shape.email })
  .meta({ examples: [{ email: 'ana@exemplo.com' }] });

const LinkToken = str()
  .trim()
  .min(1, 'must be at least 1 character')
  .max(200, 'must be at most 200 characters')
  .describe('O que vem depois de `#token=` no link do e-mail.');

/** Confirmação do e-mail pelo link (BE-148). */
export const VerifyEmailBody = z
  .strictObject({ token: LinkToken })
  .meta({ examples: [{ token: 'nT3v0m1Q2k8bW5yR7cXzL9pHs4fJ6gDaE0uVtYiOqMw' }] });

/** Troca da senha pelo link (BE-147). */
export const ResetPasswordBody = z
  .strictObject({
    token: LinkToken,
    new_password: NewPassword,
  })
  .meta({
    examples: [
      {
        token: 'nT3v0m1Q2k8bW5yR7cXzL9pHs4fJ6gDaE0uVtYiOqMw',
        new_password: 'uma-senha-longa-nova',
      },
    ],
  });

export type ResetPasswordInput = z.output<typeof ResetPasswordBody>;

const USER_EXAMPLE = {
  id: '9b2f6c1e-3a4d-4e5f-8a6b-7c8d9e0f1a2b',
  email: 'ana@exemplo.com',
  display_name: 'Ana',
  locale: 'pt-BR',
  timezone: 'America/Sao_Paulo',
  email_verified_at: '2026-12-23T15:04:05.000Z',
  is_demo: false,
};

/** Perfil do usuário logado (também o corpo de `GET /v1/me`, BE-015). */
export const User = z
  .object({
    id: z.uuid(),
    email: z.string(),
    display_name: z.string(),
    locale: z.string(),
    timezone: z.string(),
    email_verified_at: z.iso
      .datetime({ offset: true })
      .nullable()
      .describe('Quando o e-mail foi confirmado. `null` se ainda não foi.'),
    is_demo: z
      .boolean()
      .describe(
        'Conta de demonstração, dividida pelos visitantes: o que muda a conta dá `403 DEMO_ACCOUNT`.',
      ),
  })
  .meta({ id: 'User', description: 'Usuário logado.', examples: [USER_EXAMPLE] });

export type UserBody = z.output<typeof User>;

/** Resposta de cadastro e login (BE-011, BE-012). O refresh token vai só no cookie. */
export const AuthSession = z
  .object({
    access_token: z.string(),
    token_type: z.literal('Bearer'),
    expires_in: z.number().int().describe('Validade do access token, em segundos.'),
    user: User,
    default_workspace_id: z
      .uuid()
      .nullable()
      .describe(
        'O espaço que abre primeiro, pela mesma regra de `GET /v1/me`. `null` se não houver nenhum.',
      ),
  })
  .meta({
    id: 'AuthSession',
    description:
      'Sessão criada. O refresh token vem no cookie `refresh_token_<id do usuário>` (`HttpOnly; Secure; ' +
      'SameSite=Strict; Path=/v1/auth`), nunca no corpo.',
    examples: [
      {
        access_token: 'eyJhbGciOi…',
        token_type: 'Bearer',
        expires_in: 900,
        user: USER_EXAMPLE,
        default_workspace_id: '4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
      },
    ],
  });

export type AuthSessionBody = z.output<typeof AuthSession>;

/**
 * Cabeçalhos de `POST /v1/auth/refresh` e `/logout` (BE-013, BE-014): `X-Requested-With: fetch`
 * obrigatório, defesa extra contra CSRF junto com o `SameSite=Strict`. Os outros cabeçalhos
 * passam sem mudança.
 */
export const FetchHeaders = z.looseObject({
  'x-requested-with': z
    .literal('fetch', {
      error: (issue) => (issue.input === undefined ? 'required' : "must be 'fetch'"),
    })
    .describe('Sempre `fetch`: defesa contra CSRF.'),
});

const AccountId = z
  .uuid('must be a valid UUID')
  .optional()
  .describe('A conta, entre as que têm sessão neste navegador. Sem ela, a do login mais recente.');

/** Corpo opcional do refresh (BE-212). `nullish`: sem corpo, o Fastify entrega `null`. */
export const RefreshBody = z
  .strictObject({ user_id: AccountId })
  .nullish()
  .meta({ examples: [{ user_id: USER_EXAMPLE.id }] });

/** As contas com sessão neste navegador (BE-212). */
export const BrowserAccounts = z
  .object({
    data: z.array(User.pick({ id: true, display_name: true, email: true, is_demo: true })),
  })
  .meta({
    id: 'BrowserAccounts',
    examples: [
      {
        data: [
          {
            id: USER_EXAMPLE.id,
            display_name: USER_EXAMPLE.display_name,
            email: USER_EXAMPLE.email,
            is_demo: false,
          },
        ],
      },
    ],
  });

export type BrowserAccountsBody = z.output<typeof BrowserAccounts>;

/** Resposta do refresh (BE-013). O refresh token novo vai só no cookie. */
export const RefreshSession = z
  .object({
    access_token: z.string(),
    token_type: z.literal('Bearer'),
    expires_in: z.number().int().describe('Validade do access token, em segundos.'),
  })
  .meta({
    id: 'RefreshSession',
    description:
      'Access token novo. O refresh token novo vem no cookie `refresh_token_<id do usuário>` (`HttpOnly; ' +
      'Secure; SameSite=Strict; Path=/v1/auth`), nunca no corpo.',
    examples: [{ access_token: 'eyJhbGciOi…', token_type: 'Bearer', expires_in: 900 }],
  });

export type RefreshSessionBody = z.output<typeof RefreshSession>;

/**
 * Corpo opcional do logout (BE-014). `all_sessions: true` sai de todos os dispositivos, e
 * `all_accounts: true`, de todas as contas deste navegador (BE-212).
 * `nullish`: sem corpo, o Fastify entrega `null`.
 */
export const LogoutBody = z
  .strictObject({
    all_sessions: z
      .boolean({ error: 'must be a boolean' })
      .optional()
      .describe('`true` encerra todas as sessões da conta, não só a deste navegador.'),
    all_accounts: z
      .boolean({ error: 'must be a boolean' })
      .optional()
      .describe('`true` sai de todas as contas deste navegador. Não combina com os outros campos.'),
    user_id: AccountId,
  })
  .refine((b) => !b.all_accounts || (!b.all_sessions && b.user_id === undefined), {
    path: ['all_accounts'],
    message: 'must not be combined with all_sessions or user_id',
  })
  .nullish()
  .meta({ examples: [{ user_id: USER_EXAMPLE.id }, { all_accounts: true }] });

export type LogoutInput = z.output<typeof LogoutBody>;
