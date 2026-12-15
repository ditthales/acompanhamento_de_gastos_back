import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import { databasePlugin } from './db/lifecycle.js';
import authPlugin from './plugins/auth.js';
import { registerErrorHandlers } from './plugins/errors.js';
import workspacePlugin from './plugins/workspace.js';

export interface BuildAppOptions {
  /** Desliga o logger (útil nos testes). */
  logger?: boolean;
}

/**
 * Cria a aplicação Fastify com plugins e rotas, sem chamar `listen`.
 * Os testes usam `app.inject()` sobre o retorno.
 */
export async function buildApp(config: Config, options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: options.logger === false ? false : { level: config.logLevel },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.decorate('config', config);

  // BE-005: formato único de erro e 404 em toda a API.
  registerErrorHandlers(app);

  // BE-006: toda rota é protegida, salvo as marcadas com `config: { public: true }`.
  await app.register(authPlugin, { config });

  // BE-007: rotas sob /v1/workspaces/:workspaceId usam withWorkspace e declaram config.minRole.
  await app.register(workspacePlugin);

  // Plugins (BE-009, BE-010) e rotas (BE-008 em diante)
  // são registrados aqui pelas próximas issues.

  await app.register(databasePlugin, { config });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
  }
}
