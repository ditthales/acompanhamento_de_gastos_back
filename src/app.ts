import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { DestinationStream } from 'pino';
import type { Config } from './config.js';
import { databasePlugin } from './db/lifecycle.js';
import { AccessLogController, loggerOptions } from './lib/logging.js';
import { accountRoutes } from './modules/accounts/routes.js';
import { agentRoutes } from './modules/agents/routes.js';
import { auditRoutes } from './modules/audit/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { budgetRoutes } from './modules/budgets/routes.js';
import { categoryRoutes } from './modules/categories/routes.js';
import { clientErrorRoutes } from './modules/client-errors/routes.js';
import { cycleRoutes } from './modules/cycles/routes.js';
import { debtRoutes } from './modules/debts/routes.js';
import emailPlugin from './modules/email/plugin.js';
import { exportRoutes } from './modules/export/routes.js';
import { goalRoutes } from './modules/goals/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { installmentRoutes } from './modules/installments/routes.js';
import { invitationRoutes } from './modules/invitations/routes.js';
import { mcpRoutes } from './modules/mcp/routes.js';
import { meRoutes } from './modules/me/routes.js';
import { memberRoutes } from './modules/members/routes.js';
import { oauthRoutes } from './modules/oauth/routes.js';
import { peopleRoutes } from './modules/people/routes.js';
import { passkeyRoutes } from './modules/passkeys/routes.js';
import pushPlugin from './modules/push/plugin.js';
import { pushRoutes } from './modules/push/routes.js';
import { prepaidRoutes } from './modules/prepaid/routes.js';
import { recurringRoutes } from './modules/recurring/routes.js';
import { reportRoutes } from './modules/reports/routes.js';
import { settlementRoutes } from './modules/settlements/routes.js';
import { splitRuleRoutes } from './modules/split-rules/routes.js';
import { transactionRoutes } from './modules/transactions/routes.js';
import { workspaceRoutes } from './modules/workspaces/routes.js';
import authPlugin from './plugins/auth.js';
import demoPlugin from './plugins/demo.js';
import openapiPlugin from './plugins/openapi.js';
import { registerErrorHandlers } from './plugins/errors.js';
import rateLimitPlugin from './plugins/rate-limit.js';
import requestIdPlugin, { genReqId } from './plugins/request-id.js';
import securityPlugin from './plugins/security.js';
import workspacePlugin from './plugins/workspace.js';

export interface BuildAppOptions {
  /** Desliga o logger (útil nos testes). */
  logger?: boolean;
  /** Destino dos logs, no lugar do stdout (usado nos testes de log). */
  logStream?: DestinationStream;
  /** Logs legíveis com `pino-pretty` (só em desenvolvimento, ver `src/server.ts`). */
  prettyLogs?: boolean;
}

/**
 * Cria a aplicação Fastify com plugins e rotas, sem chamar `listen`.
 * Os testes usam `app.inject()` sobre o retorno.
 */
export async function buildApp(config: Config, options: BuildAppOptions = {}) {
  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : loggerOptions(config, { stream: options.logStream, pretty: options.prettyLogs }),
    // BE-010: X-Request-Id recebido (se válido) ou um ULID. A validação é nossa.
    genReqId,
    requestIdHeader: false,
    // BE-010: atrás de proxy, req.ip vem do X-Forwarded-For (limite por IP).
    trustProxy: config.trustProxy,
    // BE-008: rotas com config.accessLog = 'debug' (o /health) não poluem o log em info.
    logController: new AccessLogController(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.decorate('config', config);

  // BE-005: formato único de erro e 404 em toda a API.
  registerErrorHandlers(app);

  // BE-011: cookie do refresh token (`reply.setCookie`, `request.cookies`).
  await app.register(cookie);

  // BE-010: X-Request-Id em toda resposta.
  await app.register(requestIdPlugin);

  // BE-010: CORS e helmet. Antes da autenticação, para o preflight não exigir token.
  await app.register(securityPlugin, { config });

  // BE-006: toda rota é protegida, salvo as marcadas com `config: { public: true }`.
  await app.register(authPlugin, { config });

  // BE-007: rotas sob /v1/workspaces/:workspaceId usam withWorkspace e declaram config.minRole.
  await app.register(workspacePlugin);

  // BE-193: rotas com config.demo = 'blocked' recusam a conta de demonstração.
  await app.register(demoPlugin);

  // BE-009: OpenAPI gerado dos schemas Zod. Precisa vir antes de qualquer rota.
  await app.register(openapiPlugin, { config });

  // BE-010: limite de requisições. Precisa vir antes das rotas (aplica o limite no onRoute).
  await app.register(rateLimitPlugin);

  // BE-008: GET /health (público, fora de /v1).
  await app.register(healthRoutes);

  // BE-144: POST /v1/client-errors (pública).
  await app.register(clientErrorRoutes);

  // BE-011 a BE-014: /v1/auth (públicas).
  await app.register(authRoutes);

  // BE-015: /v1/me.
  await app.register(meRoutes);

  // BE-200: /v1/me/push e /v1/me/notification-preferences.
  await app.register(pushRoutes);

  // BE-203: /v1/me/passkeys e /v1/auth/passkey.
  await app.register(passkeyRoutes);

  // BE-020 e BE-021: /v1/workspaces e {ws}.
  await app.register(workspaceRoutes);
  await app.register(memberRoutes);
  await app.register(invitationRoutes);

  // BE-183: /v1/debts, para quem só está ligado a um cadastro.
  await app.register(debtRoutes);

  // BE-149: {ws}/export.
  await app.register(exportRoutes);
  await app.register(auditRoutes);

  // BE-023: {ws}/people.
  await app.register(peopleRoutes);

  // BE-030: {ws}/accounts.
  await app.register(accountRoutes);

  // BE-035: {ws}/categories.
  await app.register(categoryRoutes);

  // BE-121: {ws}/budgets e {ws}/cycles/:id/budgets.
  await app.register(budgetRoutes);

  // BE-040: {ws}/split-rules.
  await app.register(splitRuleRoutes);

  // BE-050: {ws}/cycles.
  await app.register(cycleRoutes);

  // BE-070: {ws}/transactions.
  await app.register(transactionRoutes);

  // BE-081: {ws}/installment-plans e {ws}/installments.
  await app.register(installmentRoutes);

  // BE-091: {ws}/recurring-templates.
  await app.register(recurringRoutes);

  // BE-101: {ws}/settlements.
  await app.register(settlementRoutes);

  // BE-124: {ws}/goals e {ws}/goal-movements.
  await app.register(goalRoutes);

  // BE-204: {ws}/prepaid-cards e {ws}/prepaid-movements.
  await app.register(prepaidRoutes);

  // BE-161: {ws}/reports.
  await app.register(reportRoutes);

  // BE-162: {ws}/agent-grants.
  await app.register(agentRoutes);

  // BE-163: /mcp/workspaces/:workspaceId, para os agentes de IA.
  await app.register(mcpRoutes);

  // BE-165: /.well-known, /oauth e /v1/oauth.
  await app.register(oauthRoutes);

  // Rotas de /v1 (BE-022 em diante) são registradas aqui pelas próximas issues.

  await app.register(databasePlugin, { config });

  // BE-146: fila de e-mails. Depois do banco, para parar antes dele no close.
  await app.register(emailPlugin);

  // BE-201: fila de notificações, pelo mesmo motivo.
  await app.register(pushPlugin);

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
  }
}
