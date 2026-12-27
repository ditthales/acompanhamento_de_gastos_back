import { z } from 'zod';

const DURATION_UNITS = { s: 1, m: 60, h: 60 * 60, d: 24 * 60 * 60 } as const;

/** Converte `15m`, `30d`, `12h`, `45s` em segundos. */
export function parseDuration(value: string): number | undefined {
  const match = /^(\d+)([smhd])$/.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] as keyof typeof DURATION_UNITS;
  if (!Number.isSafeInteger(amount) || amount <= 0) return undefined;
  return amount * DURATION_UNITS[unit];
}

const duration = z.string().transform((value, ctx) => {
  const seconds = parseDuration(value);
  if (seconds === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'duração inválida: use um número seguido de s, m, h ou d (ex.: 15m, 30d)',
    });
    return z.NEVER;
  }
  return seconds;
});

const postgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\//, 'deve ser uma URL postgres:// ou postgresql://');

const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const smtpUrl = z.string().regex(/^smtps?:\/\/[^\s/]+/, 'deve ser uma URL smtp:// ou smtps://');

const base64url = (bytes: number) =>
  z
    .string()
    .refine(
      (v) => /^[\w-]+$/.test(v) && Buffer.from(v, 'base64url').length === bytes,
      `deve ter ${bytes} bytes em base64url`,
    );

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: postgresUrl,
    // Só as migrações usam. Em produção a API nem recebe a senha do dono das tabelas (BE-141).
    MIGRATION_DATABASE_URL: postgresUrl.optional(),
    DB_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),
    JWT_SECRET: z.string().min(32, 'deve ter pelo menos 32 caracteres'),
    ACCESS_TOKEN_TTL: duration,
    REFRESH_TOKEN_TTL: duration,
    CORS_ORIGINS: z
      .string()
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0),
      )
      .pipe(z.array(z.string()).min(1, 'informe ao menos uma origem')),
    COOKIE_DOMAIN: z.string().min(1),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DOCS_ENABLED: booleanString.optional(),
    TRUST_PROXY: booleanString.default(false),
    REGISTRATION_MODE: z.enum(['open', 'invite', 'closed']).optional(),
    SMTP_URL: smtpUrl.optional(),
    MAIL_FROM: z.string().regex(/@/, 'deve ter um endereço de e-mail').optional(),
    APP_URL: z.url().optional(),
    API_URL: z.url().optional(),
    WEBAUTHN_RP_ID: z.string().min(1).optional(),
    VAPID_PUBLIC_KEY: base64url(65).optional(),
    VAPID_PRIVATE_KEY: base64url(32).optional(),
    VAPID_SUBJECT: z
      .string()
      .regex(/^(https:\/\/|mailto:)\S+$/, 'deve ser uma URL https:// ou mailto:')
      .optional(),
  })
  .superRefine((env, ctx) => {
    // BE-146: sem envio, ninguém recupera a senha, e só se descobriria quando alguém precisasse.
    if (env.NODE_ENV === 'production' && !env.SMTP_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMTP_URL'],
        message: 'obrigatória em produção',
      });
    }
    // BE-165: é o emissor dos tokens de agente. Errado, nenhum agente conecta.
    if (env.NODE_ENV === 'production' && !env.API_URL) {
      ctx.addIssue({ code: 'custom', path: ['API_URL'], message: 'obrigatória em produção' });
    }
    // BE-203: o domínio das chaves de acesso. Um valor que o navegador recusaria aparece já no boot.
    if (!env.WEBAUTHN_RP_ID) {
      if (env.NODE_ENV === 'production') {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBAUTHN_RP_ID'],
          message: 'obrigatória em produção',
        });
      }
    } else {
      const { hostname } = new URL(env.APP_URL ?? env.CORS_ORIGINS[0]!);
      if (hostname !== env.WEBAUTHN_RP_ID && !hostname.endsWith(`.${env.WEBAUTHN_RP_ID}`)) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBAUTHN_RP_ID'],
          message: 'deve ser o domínio do app (APP_URL) ou um domínio acima dele',
        });
      }
    }
    if (env.SMTP_URL && !env.MAIL_FROM) {
      ctx.addIssue({ code: 'custom', path: ['MAIL_FROM'], message: 'obrigatória com SMTP_URL' });
    }
    // BE-200: com uma faltando, as notificações ficariam desligadas sem ninguém perceber.
    const vapid = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'] as const;
    if (vapid.some((name) => env[name])) {
      for (const name of vapid.filter((name) => !env[name])) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'obrigatória com as outras VAPID_*',
        });
      }
    }
  })
  .transform((env) => ({
    nodeEnv: env.NODE_ENV,
    databaseUrl: env.DATABASE_URL,
    migrationDatabaseUrl: env.MIGRATION_DATABASE_URL,
    dbPoolSize: env.DB_POOL_SIZE,
    jwtSecret: env.JWT_SECRET,
    accessTokenTtlSeconds: env.ACCESS_TOKEN_TTL,
    refreshTokenTtlSeconds: env.REFRESH_TOKEN_TTL,
    corsOrigins: env.CORS_ORIGINS,
    cookieDomain: env.COOKIE_DOMAIN,
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    // BE-009: documentação ligada por padrão fora de produção.
    docsEnabled: env.DOCS_ENABLED ?? env.NODE_ENV !== 'production',
    // BE-010: atrás de proxy/load balancer, o IP do cliente vem do X-Forwarded-For.
    trustProxy: env.TRUST_PROXY,
    // BE-145: em produção, cadastro só por convite.
    registrationMode:
      env.REGISTRATION_MODE ??
      (env.NODE_ENV === 'production' ? ('invite' as const) : ('open' as const)),
    // BE-146: sem SMTP (fora de produção), o e-mail vai para o log ou para a memória.
    smtp: env.SMTP_URL && env.MAIL_FROM ? { url: env.SMTP_URL, from: env.MAIL_FROM } : undefined,
    // BE-200: assina as notificações. Sem ela, ficam desligadas.
    vapid:
      env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT
        ? {
            publicKey: env.VAPID_PUBLIC_KEY,
            privateKey: env.VAPID_PRIVATE_KEY,
            subject: env.VAPID_SUBJECT,
          }
        : undefined,
    // BE-203: não pode mudar depois. As chaves já criadas deixariam de valer.
    webauthnRpId: env.WEBAUTHN_RP_ID ?? 'localhost',
    // Endereço público desta API, como os agentes a alcançam.
    apiUrl: (env.API_URL ?? `http://localhost:${env.PORT}`).replace(/\/$/, ''),
    // Endereço do app nos links. Sem ele, a primeira origem do CORS.
    appUrl: (env.APP_URL ?? env.CORS_ORIGINS[0]!).replace(/\/$/, ''),
  }));

export type Config = z.output<typeof envSchema>;

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(
      `Configuração inválida. Corrija as variáveis de ambiente abaixo:\n${problems
        .map((problem) => `  - ${problem}`)
        .join('\n')}`,
    );
    this.name = 'ConfigError';
  }
}

/**
 * Valida as variáveis de ambiente. Lança `ConfigError` listando **todos** os problemas
 * de uma vez (não só o primeiro).
 */
export function parseConfig(env: Record<string, string | undefined> = process.env): Config {
  // Variável vazia conta como ausente.
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value !== ''),
  );
  const result = envSchema.safeParse(cleaned);
  if (result.success) return result.data;

  const problems = result.error.issues.map((issue) => {
    const name = issue.path.join('.') || '(ambiente)';
    const missing = issue.code === 'invalid_type' && !(name in cleaned);
    return missing ? `${name}: obrigatória e não definida` : `${name}: ${issue.message}`;
  });
  throw new ConfigError(problems);
}

/** Para o boot: em erro, imprime a mensagem e encerra com código 1. */
export function loadConfigOrExit(env: Record<string, string | undefined> = process.env): Config {
  try {
    return parseConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}
