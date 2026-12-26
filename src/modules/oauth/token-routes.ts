// `/oauth/token` e `/oauth/revoke` (BE-166): quem chama é o programa do cliente, sem navegador. Corpo e
// erros seguem o OAuth (RFC 6749, 5.2), e não as convenções da API.
import type { FastifyPluginCallback, FastifyReply } from 'fastify';
import { ApiError } from '../../lib/errors.js';
import { AUTH_RATE_LIMIT } from '../../plugins/rate-limit.js';
import {
  ACCESS_TOKEN_SECONDS,
  refreshTokens,
  revokeByToken,
  type IssuedTokens,
} from '../agents/oauth-tokens.js';
import { isClientId } from './client.js';
import { workspaceOfResource } from './metadata.js';
import { redeemCode } from './service.js';

const TOKEN_RATE_LIMIT = { ...AUTH_RATE_LIMIT, max: 60 };

class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(error);
  }
}

const invalidGrant = () =>
  new OAuthError('invalid_grant', 'the grant is invalid, expired, revoked or already used');

/** Os campos do formulário. Repetido: o OAuth manda recusar. */
class Form {
  constructor(private readonly params: URLSearchParams) {}

  optional(name: string): string | undefined {
    const values = this.params.getAll(name);
    if (values.length > 1) {
      throw new OAuthError('invalid_request', `${name} must not be repeated`);
    }
    return values[0] || undefined;
  }

  required(name: string): string {
    const value = this.optional(name);
    if (value === undefined) throw new OAuthError('invalid_request', `${name} is required`);
    return value;
  }

  /** Cliente público: não há segredo a conferir, só se o id pode ser de um. */
  clientId(): string {
    const id = this.required('client_id');
    if (!isClientId(id)) throw new OAuthError('invalid_client', 'unknown client', 401);
    return id;
  }
}

export const tokenRoutes: FastifyPluginCallback = (app, _opts, done) => {
  // Valem só para as rotas deste plugin.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 16 * 1024 },
    (_req, body, parsed) => parsed(null, new Form(new URLSearchParams(body as string))),
  );
  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof OAuthError) return fail(reply, err);
    const status = (err as { statusCode?: unknown }).statusCode;
    if (err instanceof ApiError && err.status === 429) {
      const seconds = err.details?.[0]?.seconds;
      if (typeof seconds === 'number') reply.header('retry-after', String(seconds));
      return fail(reply, new OAuthError('temporarily_unavailable', 'too many requests', 429));
    }
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return fail(
        reply,
        new OAuthError('invalid_request', 'body must be application/x-www-form-urlencoded'),
      );
    }
    req.log.error({ err }, 'erro não tratado');
    return fail(reply, new OAuthError('server_error', 'unexpected error', 500));
  });

  const form = (body: unknown) => {
    if (body instanceof Form) return body;
    throw new OAuthError('invalid_request', 'body must be application/x-www-form-urlencoded');
  };
  const config = { public: true, demo: 'allowed' as const, rateLimit: TOKEN_RATE_LIMIT };

  app.post('/oauth/token', { config, schema: { hide: true } }, async (req, reply) => {
    const body = form(req.body);
    const clientId = body.clientId();
    const grantType = body.required('grant_type');
    let tokens: IssuedTokens | undefined;

    if (grantType === 'authorization_code') {
      tokens = await redeemCode(app.config, {
        code: body.required('code'),
        client_id: clientId,
        redirect_uri: body.required('redirect_uri'),
        code_verifier: body.required('code_verifier'),
        resource: target(body.required('resource')).resource,
      });
    } else if (grantType === 'refresh_token') {
      const resource = body.optional('resource');
      tokens = await refreshTokens(body.required('refresh_token'), {
        clientId,
        workspaceId: resource === undefined ? undefined : target(resource).workspaceId,
      });
    } else {
      throw new OAuthError('unsupported_grant_type', 'use authorization_code or refresh_token');
    }
    if (!tokens) throw invalidGrant();

    return reply.header('cache-control', 'no-store').send({
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: tokens.refreshToken,
      scope: tokens.scopes.join(' '),
    });
  });

  app.post('/oauth/revoke', { config, schema: { hide: true } }, async (req, reply) => {
    const body = form(req.body);
    await revokeByToken(body.required('token'), body.clientId());
    // Sempre 200: a resposta não diz se o token existia.
    return reply.header('cache-control', 'no-store').send();
  });

  function target(resource: string) {
    const workspaceId = workspaceOfResource(app.config, resource);
    if (!workspaceId) {
      throw new OAuthError('invalid_target', 'resource must be the MCP endpoint URL');
    }
    return { resource, workspaceId };
  }

  done();
};

const fail = (reply: FastifyReply, { status, error, description }: OAuthError) =>
  reply
    .code(status)
    .header('cache-control', 'no-store')
    .send({ error, error_description: description });
