import { buildApp } from './app.js';
import { loadConfigOrExit } from './config.js';

const config = loadConfigOrExit();
const app = await buildApp(config, { prettyLogs: wantsPrettyLogs() });

/**
 * `pino-pretty` só em desenvolvimento, num terminal e se estiver instalado (é dependência de
 * desenvolvimento: a imagem Docker não o tem). Fora disso, JSON puro.
 */
function wantsPrettyLogs(): boolean {
  if (config.nodeEnv !== 'development' || !process.stdout.isTTY) return false;
  try {
    import.meta.resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

let closing = false;
async function shutdown(signal: NodeJS.Signals) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'encerrando');
  try {
    await app.close(); // fecha o pool no hook onClose
    process.exit(0);
  } catch (error) {
    app.log.error(error, 'erro ao encerrar');
    process.exit(1);
  }
}

process.on('SIGTERM', (signal) => void shutdown(signal));
process.on('SIGINT', (signal) => void shutdown(signal));

// Sem isto, o Node escreve o erro inteiro no log, com os objetos dentro dele (BE-144).
for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(event, (err: unknown) => {
    app.log.fatal({ err }, 'erro fatal');
    process.exit(1);
  });
}

try {
  await app.listen({ host: '0.0.0.0', port: config.port });
  app.outbox.start();
  app.pushOutbox?.start();
  app.dueReminders?.start();
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
