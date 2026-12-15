import type { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';
import type { IncomingMessage } from 'node:http';
import { ulid } from 'ulid';

/** Cabeçalho do id da requisição, recebido e devolvido. */
export const REQUEST_ID_HEADER = 'x-request-id';

/** Até 64 caracteres `[A-Za-z0-9-_]`: o resto é recusado para não levar lixo ao log. */
const VALID_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** O `X-Request-Id` recebido, se for aceitável. Cabeçalho repetido conta como inválido. */
export function validRequestId(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && VALID_REQUEST_ID.test(value) ? value : undefined;
}

/**
 * `genReqId` do Fastify (BE-010): usa o `X-Request-Id` recebido (o frontend ou o proxy podem
 * mandar o seu, para rastrear a mesma requisição dos dois lados) ou gera um ULID. Vai em
 * `Fastify({ genReqId, requestIdHeader: false })`: a validação é nossa.
 */
export const genReqId = (req: IncomingMessage): string =>
  validRequestId(req.headers[REQUEST_ID_HEADER]) ?? ulid();

/**
 * Devolve `X-Request-Id` em toda resposta, inclusive erros, 404 e respostas do limite de
 * requisições. O corpo de erro (BE-005) já traz o mesmo valor em `request_id`.
 */
const requestIdPlugin: FastifyPluginCallback = (app, _opts, done) => {
  app.addHook('onSend', (req, reply, payload, next) => {
    reply.header('X-Request-Id', req.id);
    next(null, payload);
  });
  done();
};

export default fp(requestIdPlugin, { name: 'request-id', fastify: '5.x' });
