import type { FastifyPluginCallback } from 'fastify';
import type { Config } from '../config.js';
import { closePool, initPool } from './pool.js';

/**
 * Liga o ciclo de vida do pool ao da aplicação: cria o pool (sem conectar ainda)
 * e o fecha em `app.close()`.
 */
export const databasePlugin: FastifyPluginCallback<{ config: Config }> = (
  app,
  { config },
  done,
) => {
  initPool(config, (err) => app.log.warn({ err }, 'conexão com o banco caiu'));
  app.addHook('onClose', async () => {
    await closePool();
  });
  done();
};
