import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
import type { Config } from '../config.js';
import { APP_VERSION } from '../lib/version.js';

/** Prefixo da documentação: `GET /docs` (UI) e `GET /docs/openapi.json` (arquivo). */
export const DOCS_PREFIX = '/docs';

/** Tags do OpenAPI, uma por módulo, na ordem em que aparecem na UI. */
export const OPENAPI_TAGS = [
  { name: 'health', description: 'Saúde da API' },
  { name: 'client-errors', description: 'Erros do navegador' },
  { name: 'auth', description: 'Cadastro, login e sessão' },
  { name: 'me', description: 'Usuário logado' },
  { name: 'push', description: 'Notificações' },
  { name: 'passkeys', description: 'Chaves de acesso (Face ID ou digital)' },
  { name: 'workspaces', description: 'Espaços de trabalho' },
  { name: 'members', description: 'Membros do espaço' },
  { name: 'invitations', description: 'Convites para o espaço' },
  { name: 'debts', description: 'O que eu devo no espaço de outra pessoa' },
  { name: 'people', description: 'Pessoas' },
  { name: 'accounts', description: 'Contas' },
  { name: 'categories', description: 'Categorias' },
  { name: 'budgets', description: 'Orçamentos por categoria' },
  { name: 'split-rules', description: 'Regras de divisão' },
  { name: 'cycles', description: 'Ciclos' },
  { name: 'statements', description: 'Faturas' },
  { name: 'transactions', description: 'Lançamentos' },
  { name: 'installments', description: 'Parcelamentos' },
  { name: 'recurring', description: 'Recorrentes' },
  { name: 'settlements', description: 'Acertos e saldos' },
  { name: 'goals', description: 'Metas e reservas' },
  { name: 'prepaid', description: 'Cartões pré-pagos' },
  { name: 'reports', description: 'Relatórios' },
  { name: 'agents', description: 'Agentes de IA' },
  { name: 'audit', description: 'Histórico de alterações' },
] as const;

export type OpenApiTag = (typeof OPENAPI_TAGS)[number]['name'];

/** Uma rota registrada (método + URL no formato do Fastify, `:param`). */
export interface RegisteredRoute {
  method: string;
  url: string;
}

/** O schema JSON aceita `null` (um corpo `.nullish()` do Zod vira `anyOf [..., null]`). */
const acceptsNull = (schema: unknown): boolean => {
  const s = schema as { type?: unknown; anyOf?: unknown[] } | undefined;
  return s?.type === 'null' || (Array.isArray(s?.anyOf) && s.anyOf.some(acceptsNull));
};

interface RequestBody {
  required?: boolean;
  content?: Record<string, { schema?: unknown }>;
}

/**
 * O `@fastify/swagger` marca todo `requestBody` como obrigatório. Corpo que aceita `null` (sem
 * corpo, o Fastify entrega `null`) é opcional de fato: sai com `required: false`.
 */
const optionalBodies: typeof jsonSchemaTransformObject = (input) => {
  const doc = jsonSchemaTransformObject(input) as {
    paths?: Record<string, Record<string, { requestBody?: RequestBody }>>;
  };
  for (const ops of Object.values(doc.paths ?? {})) {
    for (const { requestBody: body } of Object.values(ops)) {
      if (body && Object.values(body.content ?? {}).some((m) => acceptsNull(m.schema))) {
        body.required = false;
      }
    }
  }
  return doc;
};

const isDocsRoute = (url: string) => url === DOCS_PREFIX || url.startsWith(`${DOCS_PREFIX}/`);

/**
 * Documentação OpenAPI 3.1 gerada dos schemas Zod das rotas (BE-009).
 *
 * - Registrado **antes** das rotas: o `@fastify/swagger` só enxerga rotas criadas depois dele.
 * - `GET /docs` (UI) e `GET /docs/openapi.json` só existem com `DOCS_ENABLED` (padrão: ligado
 *   fora de produção). O `app.swagger()` funciona sempre, e é o que `npm run openapi` usa.
 * - Rotas públicas (`config.public`) saem no contrato com `security: []` (sem cadeado), sem
 *   precisar repetir isso no schema de cada rota.
 * - Corpo que aceita `null` (opcional, como o do logout) sai com `requestBody.required: false`.
 * - `app.registeredRoutes` guarda toda rota registrada, para o teste de paridade com o
 *   `openapi.json` (`test/openapi.test.ts`).
 */
const openapiPlugin: FastifyPluginAsync<{ config: Config }> = async (app, { config }) => {
  const routes: RegisteredRoute[] = [];
  app.decorate('registeredRoutes', routes);

  app.addHook('onRoute', (route) => {
    if (isDocsRoute(route.url)) {
      // A UI e o arquivo são públicos e ficam fora do próprio contrato.
      route.config = { ...route.config, public: true };
      route.schema = { ...route.schema, hide: true };
      return;
    }

    if (route.config?.public === true && route.schema && route.schema.security === undefined) {
      route.schema = { ...route.schema, security: [] };
    }

    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) routes.push({ method: String(method), url: route.url });
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tudo Acertado API',
        description:
          'API do Tudo Acertado. Valores em centavos (inteiros), datas `YYYY-MM-DD` ' +
          'e erros no formato único `{ "error": { … } }`.',
        version: APP_VERSION,
      },
      servers: [{ url: '/' }],
      components: {
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
      security: [{ bearer: [] }],
      tags: OPENAPI_TAGS.map((tag) => ({ ...tag })),
    },
    transform: jsonSchemaTransform,
    transformObject: optionalBodies,
  });

  if (!config.docsEnabled) return;

  await app.register(swaggerUi, { routePrefix: DOCS_PREFIX });
  app.get(`${DOCS_PREFIX}/openapi.json`, () => app.swagger());
};

export default fp(openapiPlugin, { name: 'openapi', fastify: '5.x', dependencies: ['auth'] });

declare module 'fastify' {
  interface FastifyInstance {
    /** Toda rota registrada depois do plugin de OpenAPI (BE-009), menos as de `/docs`. */
    registeredRoutes: RegisteredRoute[];
  }
}
