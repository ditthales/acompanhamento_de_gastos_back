import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { translatePgError } from '../db/errors.js';
import { ApiError, MESSAGES, type ErrorDetail } from '../lib/errors.js';

/** Corpo de toda resposta de erro da API (BE-005). */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: ErrorDetail[];
    request_id: string;
  };
}

function send(reply: FastifyReply, req: FastifyRequest, err: ApiError) {
  const body: ErrorBody = {
    error: {
      code: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
      request_id: req.id,
    },
  };
  // BE-010: todo 429 diz em quanto tempo tentar de novo, também no cabeçalho.
  const retryAfter = err.details?.find((d) => d.issue === 'retry_after')?.seconds;
  if (err.status === 429 && typeof retryAfter === 'number' && !reply.hasHeader('retry-after')) {
    reply.header('Retry-After', String(retryAfter));
  }
  return reply.status(err.status).send(body);
}

interface ValidationItem {
  instancePath?: string;
  keyword?: string;
  message?: string;
  params?: Record<string, unknown>;
}

/**
 * Um item de validação do Zod (via `fastify-type-provider-zod`) ou do Ajv vira um ou mais
 * `details`. O caminho já vem relativo à origem (`/participants/1/percent`), então basta
 * trocar `/` por `.`. Campo desconhecido (`z.strictObject`) vira um item por chave.
 */
function toDetails(v: ValidationItem): ErrorDetail[] {
  const base = (v.instancePath ?? '').replace(/^\//, '').split('/').filter(Boolean);
  const keys = v.params?.keys;
  if (v.keyword === 'unrecognized_keys' && Array.isArray(keys)) {
    return keys.map((k) => ({ field: [...base, String(k)].join('.'), issue: 'unknown field' }));
  }
  const message = v.message ?? 'invalid';
  const issue =
    v.keyword === 'invalid_type' && /received undefined$/.test(message) ? 'required' : message;
  return [base.length > 0 ? { field: base.join('.'), issue } : { issue }];
}

const validationError = (details?: ErrorDetail[]) =>
  new ApiError(400, 'VALIDATION_ERROR', undefined, details);

/**
 * Formato único de erro em toda a API. Registrado direto na instância raiz (sem
 * encapsulamento), para valer em todas as rotas e plugins.
 */
export function registerErrorHandlers(app: FastifyInstance) {
  app.setErrorHandler((error: unknown, req, reply) => {
    // 1. Erros da própria API e do banco (o tradutor devolve o erro original se não souber).
    const err = translatePgError(error);
    if (err instanceof ApiError) return send(reply, req, err);

    // 2. Validação de entrada (Zod pelo validatorCompiler, ou qualquer schema do Fastify).
    if (hasZodFastifySchemaValidationErrors(err)) {
      return send(reply, req, validationError(err.validation.flatMap(toDetails)));
    }
    const fastifyErr = err as Partial<FastifyError> | undefined;
    if (Array.isArray(fastifyErr?.validation)) {
      return send(reply, req, validationError(fastifyErr.validation.flatMap(toDetails)));
    }

    // 3. Outros 4xx do Fastify (JSON malformado, 415, corpo grande demais…).
    const status = fastifyErr?.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return send(reply, req, validationError([{ issue: fastifyErr?.code ?? 'bad_request' }]));
    }

    // 4. Qualquer outro: loga com stack e responde sem stack nem SQL.
    req.log.error({ err }, 'erro não tratado');
    return send(reply, req, new ApiError(500, 'INTERNAL', MESSAGES.INTERNAL));
  });

  app.setNotFoundHandler((req, reply) => send(reply, req, new ApiError(404, 'NOT_FOUND')));
}
