import {
  LogController,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { DestinationStream } from 'pino';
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
];

const AUTH_PREFIX = '/v1/auth/';

/** URL para o log: sem query string em `/v1/auth/*` (lá nada da URL interessa ao log). */
export function logUrl(url: string): string {
  return url.startsWith(AUTH_PREFIX) ? url.split('?')[0]! : url;
}

/**
 * Opções do logger do Fastify (pino), em JSON (BE-010).
 *
 * - `req` sai só com `id`, `method` e `url`; `res`, só com `statusCode`. Nunca cabeçalhos
 *   (`Authorization`, cookies) nem corpo: nada de senha nem de valor financeiro no log.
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
