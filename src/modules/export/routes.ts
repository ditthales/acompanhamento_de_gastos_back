// Registra as rotas no Fastify: papel mínimo, schemas e chamada ao serviço. Sem SQL.
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { FastifyPluginCallback } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Limiter } from '../../lib/limiter.js';
import { errorResponses, WsParams } from '../../lib/schemas.js';
import { withWorkspace } from '../../plugins/workspace.js';
import { ExportQuery, WorkspaceExport } from './schemas.js';
import { exportWorkspace } from './service.js';

/**
 * Cada exportação prende uma conexão do banco enquanto a pessoa baixa. Por isso, no máximo 2 ao mesmo
 * tempo no processo (as outras esperam) e um prazo para quem baixa devagar demais.
 */
const slots = new Limiter(2);
const DEADLINE_MS = 5 * 60_000;

const CONTENT_TYPES = {
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
} as const;

/** Rota de `{ws}/export` (BE-149). */
export const exportRoutes: FastifyPluginCallback = (instance, _opts, done) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/v1/workspaces/:workspaceId/export',
    {
      config: { minRole: 'owner', rateLimit: { max: 5, timeWindow: '1 hour' } },
      schema: {
        summary: 'Exportar os dados do espaço',
        description:
          'Baixa um arquivo, com o nome no `Content-Disposition`. `json`: todos os registros do ' +
          'espaço, inclusive arquivados e excluídos. `csv`: os lançamentos não excluídos, com nomes ' +
          'no lugar de ids, `;` como separador e vírgula decimal, para abrir em planilha. Só o ' +
          'owner pode. Não leva senhas nem e-mails. Se algo falha no meio, a conexão é cortada: o ' +
          'download termina com erro, nunca com um arquivo incompleto. Limite de 5 por hora por ' +
          'usuário.',
        tags: ['workspaces'],
        params: WsParams,
        querystring: ExportQuery,
        response: {
          200: {
            description: 'O arquivo.',
            content: {
              'application/json': { schema: WorkspaceExport },
              'text/csv': { schema: z.string() },
            },
          },
          ...errorResponses(400, 401, 403, 404, 429),
        },
      },
    },
    async (req, reply) => {
      const { format } = req.query;
      let started = false;
      const send = () =>
        withWorkspace(
          req,
          async ({ tx, ws }) => {
            const { filename, chunks } = await exportWorkspace(tx, ws.id, format);
            const file = Readable.from(chunks, { signal: AbortSignal.timeout(DEADLINE_MS) });
            started = true;
            reply
              .type(CONTENT_TYPES[format])
              .header('Content-Disposition', `attachment; filename="${filename}"`)
              .send(file as never);
            // A transação fica aberta até o arquivo acabar.
            await finished(file);
          },
          { snapshot: true },
        );
      try {
        await slots.run(send);
      } catch (error) {
        // Depois de começar, o Fastify já registrou o erro e cortou a conexão.
        if (!started) throw error;
      }
      return reply;
    },
  );

  done();
};
