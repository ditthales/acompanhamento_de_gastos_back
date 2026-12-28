import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Tx } from '../../db/tx.js';
import { ApiError, MESSAGES } from '../../lib/errors.js';
import { runInWorkspace, type WsCtx } from '../../plugins/workspace.js';
import type { ActiveGrant, AgentScope } from '../agents/repository.js';
import { USER_TEXT_WARNING } from './lib/fields.js';
import { findPointOfView, PointOfView } from './lib/point-of-view.js';

/** Tempo máximo de uma ferramenta, somando todas as consultas dela. */
export const TOOL_TIMEOUT_MS = 10_000;

/** Uma ferramenta para agentes. `run` chama os serviços da API, nunca SQL próprio. */
export interface Tool<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  /** É por aqui que o agente escolhe a ferramenta: dizer que perguntas ela responde. */
  description: string;
  /** Sem este escopo na autorização, a ferramenta nem aparece na lista. */
  scope: AgentScope;
  /**
   * A resposta fala de "eu", "minha parte" ou "me deve"? Se sim, ganha `point_of_view` quando quem
   * autorizou o agente não é a pessoa "eu" do espaço (BE-207).
   */
  usesPointOfView: boolean;
  input: I;
  output: O;
  run(ctx: WsCtx, input: z.output<I>): Promise<z.output<O>>;
}

/** Guarda a ferramenta sem os tipos de entrada e saída, para caberem todas na mesma lista. */
export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(tool: Tool<I, O>): Tool {
  if (!tool.usesPointOfView) return tool;
  const warned = tool.description.includes(USER_TEXT_WARNING);
  return {
    ...tool,
    description: warned ? tool.description : tool.description + USER_TEXT_WARNING,
    output: tool.output.extend({ point_of_view: PointOfView.optional() }),
    async run(ctx, input) {
      const data = await tool.run(ctx, input as z.output<I>);
      const pointOfView = await findPointOfView(ctx);
      // Na frente, para o agente ler antes dos números.
      return pointOfView ? { point_of_view: pointOfView, ...data } : data;
    },
  };
}

/** Os erros de validação em português. O resto da API os dá em inglês, para o frontend traduzir. */
const PT_ERRORS = z.locales.pt().localeError;

/** Quem está chamando e onde anotar como terminou (a rota escreve a linha de log). */
export interface ToolSession {
  agent: ActiveGrant;
  log: FastifyBaseLogger;
  requestId: string;
  /** `ok` ou o `code` do erro. Fica vazio se a chamada foi recusada antes de chegar à ferramenta. */
  result?: string;
}

/**
 * Roda uma ferramenta numa transação da pessoa que autorizou o agente, com o RLS e o papel dela. As de
 * leitura rodam em transação só de leitura: uma gravação por engano falha no banco.
 *
 * Os argumentos são conferidos aqui, e não pelo SDK, para o erro dizer em português o que corrigir.
 *
 * Passou do tempo: o agente recebe o erro na hora, e a transação para na consulta seguinte.
 */
export async function runTool(
  tool: Tool,
  session: ToolSession,
  input: unknown,
  timeoutMs = TOOL_TIMEOUT_MS,
): Promise<{ data: Record<string, unknown> } | { error: string }> {
  const readOnly = tool.scope === 'finance:read';
  const args = tool.input.safeParse(input ?? {}, { error: PT_ERRORS });
  if (!args.success) {
    session.result = 'VALIDATION_ERROR';
    const problems = args.error.issues.map(({ path, message }) =>
      path.length > 0 ? `\`${path.join('.')}\`: ${message}` : message,
    );
    return { error: `Corrija os argumentos. ${problems.join('. ')}.` };
  }
  const expired = AbortSignal.timeout(timeoutMs);
  const timeout = new Promise<never>((_resolve, reject) => {
    expired.addEventListener('abort', () => reject(new ApiError(503, 'TIMEOUT')));
  });
  const work = runInWorkspace(
    {
      userId: session.agent.user_id,
      workspaceId: session.agent.workspace_id,
      minRole: readOnly ? 'viewer' : 'editor',
      readOnly,
      origin: { requestId: session.requestId, grantId: session.agent.id },
    },
    (ctx) => tool.run({ ...ctx, tx: stopWhen(expired, ctx.tx) }, args.data),
  );
  try {
    const data = await Promise.race([work, timeout]);
    session.result = 'ok';
    return { data };
  } catch (err) {
    if (err instanceof ApiError) {
      session.result = err.code;
      return { error: err.message };
    }
    session.result = 'INTERNAL';
    session.log.error({ err, tool: tool.name }, 'erro não tratado em ferramenta de agente');
    return { error: MESSAGES.INTERNAL };
  }
}

/** O mesmo `tx`, que se recusa a começar outra consulta depois do sinal. */
function stopWhen(signal: AbortSignal, tx: Tx): Tx {
  const query = (...args: unknown[]) => {
    if (signal.aborted) return Promise.reject(new ApiError(503, 'TIMEOUT'));
    return (tx.query as (...a: unknown[]) => unknown)(...args);
  };
  return { query: query as Tx['query'] };
}
