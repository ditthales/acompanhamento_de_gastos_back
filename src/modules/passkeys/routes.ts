// Registra as rotas no Fastify: schemas e chamada ao serviço. Sem SQL.
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withUserTx } from '../../db/tx.js';
import { errorResponses } from '../../lib/schemas.js';
import { AUTH_RATE_LIMIT } from '../../plugins/rate-limit.js';
import { AuthSession } from '../auth/schemas.js';
import { readRefreshTokens, setRefreshCookie } from '../auth/session.js';
import {
  CreatePasskeyBody,
  Passkey,
  PasskeyCreationOptions,
  PasskeyList,
  PasskeyLoginBody,
  PasskeyOptionsBody,
  PasskeyParams,
  PasskeyRequestOptions,
  RenamePasskeyBody,
} from './schemas.js';
import * as service from './service.js';

/** Rotas de `/v1/me/passkeys` e `/v1/auth/passkey` (BE-203). */
export const passkeyRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/v1/me/passkeys/options',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Começar a criar uma chave de acesso',
        description:
          'Pede a senha atual e devolve as opções para o aparelho criar a chave, que valem 5 minutos ' +
          'e uma tentativa. Senha errada dá `401 INVALID_CREDENTIALS` e conta para o bloqueio do login ' +
          '(`429`). Com 10 chaves, `422 too_many_passkeys`. Na conta de demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['passkeys'],
        body: PasskeyOptionsBody,
        response: { 200: PasskeyCreationOptions, ...errorResponses(400, 401, 403, 422, 429) },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return service.creationOptions(app.config, app.loginLockout, req.user.id, req.body.password);
    },
  );

  app.post(
    '/v1/me/passkeys',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Criar uma chave de acesso',
        description:
          'Confere a resposta do aparelho e guarda a chave pública. A pessoa recebe um e-mail de ' +
          'aviso. Desafio vencido, repetido ou de outra pessoa, origem errada ou aparelho que não ' +
          'conferiu quem é: `400 INVALID_PASSKEY`. Chave já cadastrada: `409 CONFLICT`. Na conta de ' +
          'demonstração, `403 DEMO_ACCOUNT`.',
        tags: ['passkeys'],
        body: CreatePasskeyBody,
        response: { 201: Passkey, ...errorResponses(400, 401, 403, 409, 422, 429) },
      },
    },
    async (req, reply) =>
      reply.code(201).send(await service.createPasskey(app.config, req.user.id, req.body)),
  );

  app.get(
    '/v1/me/passkeys',
    {
      schema: {
        summary: 'Listar as próprias chaves de acesso',
        tags: ['passkeys'],
        response: { 200: PasskeyList, ...errorResponses(401, 429) },
      },
    },
    (req) => withUserTx(req.user.id, (tx) => service.listPasskeys(tx, req.user.id)),
  );

  app.patch(
    '/v1/me/passkeys/:id',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Renomear uma chave de acesso',
        tags: ['passkeys'],
        params: PasskeyParams,
        body: RenamePasskeyBody,
        response: { 200: Passkey, ...errorResponses(400, 401, 403, 404, 429) },
      },
    },
    (req) =>
      withUserTx(req.user.id, (tx) =>
        service.renamePasskey(tx, req.user.id, req.params.id, req.body.name),
      ),
  );

  app.delete(
    '/v1/me/passkeys/:id',
    {
      config: { demo: 'blocked' },
      schema: {
        summary: 'Apagar uma chave de acesso',
        description:
          'Ela deixa de entrar na hora, mesmo que continue aparecendo no aparelho. As sessões abertas ' +
          'com ela continuam.',
        tags: ['passkeys'],
        params: PasskeyParams,
        response: {
          204: z.null().describe('Apagada.'),
          ...errorResponses(400, 401, 403, 404, 429),
        },
      },
    },
    async (req, reply) => {
      await withUserTx(req.user.id, (tx) => service.deletePasskey(tx, req.user.id, req.params.id));
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/v1/auth/passkey/options',
    {
      config: { public: true, demo: 'allowed', rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Começar a entrar com uma chave de acesso',
        description:
          'Opções para o aparelho, que valem 5 minutos e uma tentativa. Não pede e-mail: a resposta é ' +
          'igual para qualquer um. Limite de 10 por minuto por IP.',
        tags: ['auth'],
        response: { 200: PasskeyRequestOptions, ...errorResponses(429) },
      },
    },
    async (_req, reply) => {
      reply.header('cache-control', 'no-store');
      return service.loginOptions(app.config);
    },
  );

  app.post(
    '/v1/auth/passkey/login',
    {
      config: { public: true, demo: 'allowed', rateLimit: AUTH_RATE_LIMIT },
      schema: {
        summary: 'Entrar com uma chave de acesso',
        description:
          'Confere a resposta do aparelho e abre a sessão, com a mesma resposta e o mesmo cookie de ' +
          '`POST /v1/auth/login`. Toda recusa dá `401 INVALID_PASSKEY`, sem dizer o motivo, menos com ' +
          '5 outras contas neste navegador (`409 TOO_MANY_ACCOUNTS`). Limite de ' +
          '10 por minuto por IP.',
        tags: ['auth'],
        body: PasskeyLoginBody,
        response: { 200: AuthSession, ...errorResponses(400, 401, 409, 429) },
      },
    },
    async (req, reply) => {
      const { body, session } = await service.passkeyLogin(
        { config: app.config, accessTokens: app.accessTokens },
        req.body,
        req.headers['user-agent'],
        readRefreshTokens(req.cookies),
      );
      setRefreshCookie(reply, app.config, session);
      return reply.send(body);
    },
  );

  done();
};
