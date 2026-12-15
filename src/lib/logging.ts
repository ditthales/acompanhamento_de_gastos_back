import { LogController, type FastifyReply, type FastifyRequest } from 'fastify';

/**
 * Log de acesso do Fastify (`incoming request` / `request completed`) com uma exceção: rotas com
 * `config: { accessLog: 'debug' }` logam esses dois eventos em `debug` em vez de `info`. Serve
 * para o `GET /health` (BE-008), chamado a cada poucos segundos pelo orquestrador, não poluir os
 * logs. Erros continuam saindo no nível normal.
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
    if (!error && isQuiet(request)) {
      reply.log.debug({ res: reply, responseTime: reply.elapsedTime }, 'request completed');
      return;
    }
    super.requestCompleted(error, request, reply);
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
