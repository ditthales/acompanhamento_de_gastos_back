import {
  LogController,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import { stdSerializers, type DestinationStream } from 'pino';
import type { Config } from '../config.js';

/**
 * Caminhos que o pino apaga de qualquer log (BE-010). Os serializers abaixo já não incluem
 * cabeçalhos nem corpo; isto é a segunda camada, para quem logar um objeto à mão.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  '*.password',
  '*.current_password',
  '*.new_password',
  '*.refresh_token',
  '*.access_token',
  '*.token',
  '*.email',
  '*.invite_code',
];

/**
 * URL para o log, sem query string: a busca de lançamentos (`?q=`) traz a descrição (BE-144). E sem o
 * token do convite, que dá acesso ao espaço (BE-182).
 */
export function logUrl(url: string): string {
  return url.split('?')[0]!.replace(/^(\/v1\/invitations\/).+/, '$1…');
}

/** O que sai de um erro no log. O resto pode ter dados: o `detail` do PostgreSQL traz a linha. */
const ERROR_FIELDS = [
  'type',
  'message',
  'stack',
  'code',
  'statusCode',
  'schema',
  'table',
  'column',
  'constraint',
  'routine',
] as const;

/** Erro no log (BE-144): mensagem, pilha e os campos que dizem onde foi, nunca os valores. */
export function logError(err: Error) {
  const all = stdSerializers.err(err) as unknown as Record<string, unknown>;
  const safe = Object.fromEntries(
    ERROR_FIELDS.filter((key) => all[key] !== undefined).map((key) => [key, all[key]]),
  );
  // Classe 22 do PostgreSQL (dado inválido): a mensagem cita o valor entre aspas.
  if (typeof safe.code === 'string' && /^22[0-9A-Z]{3}$/.test(safe.code)) {
    const message = String(safe.message);
    const masked = message.replace(/"[^"]*"/g, '"…"');
    safe.message = masked;
    safe.stack = String(safe.stack).replaceAll(message, masked);
  }
  return safe as { type: string; message: string; stack: string; [key: string]: unknown };
}

/**
 * Opções do logger do Fastify (pino), em JSON (BE-010).
 *
 * - `req` sai só com `id`, `method` e `url`; `res`, só com `statusCode`. Nunca cabeçalhos
 *   (`Authorization`, cookies) nem corpo: nada de senha nem de valor financeiro no log.
 * - `err` sai com a pilha, mas sem os valores que o PostgreSQL põe no erro (`logError`).
 * - `stream` substitui o stdout (testes de log); `pretty` usa o `pino-pretty` (só em
 *   desenvolvimento, decidido em `src/server.ts`).
 */
export function loggerOptions(
  config: Config,
  options: { stream?: DestinationStream | undefined; pretty?: boolean | undefined } = {},
): Exclude<FastifyServerOptions['logger'], boolean | undefined> {
  return {
    level: config.logLevel,
    redact: { paths: REDACT_PATHS, remove: true },
    serializers: {
      req: (req: FastifyRequest) => ({ id: req.id, method: req.method, url: logUrl(req.url) }),
      err: logError,
      res: (reply: { statusCode: number }) => ({ statusCode: reply.statusCode }),
    },
    ...(options.stream ? { stream: options.stream } : {}),
    ...(options.pretty && !options.stream
      ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss.l' } } }
      : {}),
  };
}

/** Campos de toda linha de fim de requisição: rota, status, duração e quem chamou. */
function completion(request: FastifyRequest, reply: FastifyReply) {
  return {
    res: reply,
    route: request.routeOptions.url,
    status: reply.statusCode,
    ms: Math.round(reply.elapsedTime * 100) / 100,
    responseTime: reply.elapsedTime,
    // `request.user` é `null` até o hook de autenticação preencher (BE-006).
    user_id: (request.user as { id: string } | null)?.id,
    // O mesmo para `request.agent`, nas rotas de agente (BE-163).
    grant_id: (request.agent as { id: string } | null)?.id,
  };
}

/**
 * Log de acesso do Fastify (`incoming request` / `request completed`).
 *
 * - A linha `request completed` leva `route`, `status`, `ms`, `user_id` e o `reqId` (BE-010).
 *   Uma linha por requisição, sem corpo de requisição nem de resposta.
 * - Rotas com `config: { accessLog: 'debug' }` logam esses dois eventos em `debug` em vez de
 *   `info`. Serve para o `GET /health` (BE-008), chamado a cada poucos segundos pelo
 *   orquestrador, não poluir os logs. Erros continuam saindo no nível normal.
 */
export class AccessLogController extends LogController {
  override incomingRequest(request: FastifyRequest, reply: FastifyReply) {
    if (isQuiet(request)) {
      request.log.debug({ req: request }, 'incoming request');
      return;
    }
    super.incomingRequest(request, reply);
  }

  override requestCompleted(
    error: Error | null | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const fields = completion(request, reply);
    if (error) {
      reply.log.error({ ...fields, err: error }, 'request errored');
    } else if (isQuiet(request)) {
      reply.log.debug(fields, 'request completed');
    } else {
      reply.log.info(fields, 'request completed');
    }
  }
}

function isQuiet(request: FastifyRequest): boolean {
  return request.routeOptions.config.accessLog === 'debug';
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /** `'debug'` rebaixa o log de acesso da rota de `info` para `debug` (BE-008). */
    accessLog?: 'debug';
  }
}
